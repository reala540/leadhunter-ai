-- Follow-ups, stage 4: sending approved follow-ups at their time, from the scheduled job (no browser needed).
-- Sending mode: 'dry_run' (the default: records what it would send and when, sends nothing), 'live', or 'off'.
-- Before every follow-up: the conversation is checked for a reply, bounce or unsubscribe (a failed check postpones
-- it, never assumes "no reply"); then one locked step re-checks everything and claims it. An email whose result was not
-- recorded is never sent again: it is looked up in Sent by the app's label, and if it cannot be found it waits for you.

alter table public.owner_settings add column followups_sending text not null default 'dry_run'
  check (followups_sending in ('off', 'dry_run', 'live'));
alter table public.followups drop constraint followups_status_check;
alter table public.followups add constraint followups_status_check
  check (status in ('scheduled', 'held', 'drafted', 'approved', 'sending', 'sent', 'skipped', 'cancelled', 'needs_decision'));

-- Moves a drafted or approved follow-up whose sending window has passed to its next sending day (same rules as when
-- it was planned). It is never sent outside its window to catch up.
create function public.roll_followup_forward(target uuid, why text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  f public.followups;
  lead public.businesses;
  day date;
  off text;
  skipped text[] := '{}';
begin
  select * into f from public.followups where id = target for update;
  if not found or f.status not in ('drafted', 'approved') then return; end if;
  select * into lead from public.businesses where id = f.business_id;
  if lead.time_zone is null then return; end if;
  day := greatest(f.scheduled_date + 1, (now() at time zone lead.time_zone)::date);
  if day = (now() at time zone lead.time_zone)::date and now() >= ((day + time '16:00') at time zone lead.time_zone) then day := day + 1; end if;
  for attempt in 1..60 loop
    off := public.day_off_reason(lead.country, lead.subdivision_code, day);
    exit when off is null;
    if off = 'no holiday data' then
      update public.followups set status = 'held', reason = format('Held: no holiday data for %s in %s yet', lead.subdivision_code, extract(year from day)),
          updated_at = now(), history = history || public.followup_event('held', 'No holiday data for the next sending day')
        where id = f.id;
      return;
    end if;
    skipped := skipped || format('%s is %s', to_char(day, 'Dy Mon DD'), off);
    day := day + 1;
  end loop;
  update public.followups set scheduled_date = day, window_start = (day + time '10:00') at time zone lead.time_zone,
      window_end = (day + time '16:00') at time zone lead.time_zone,
      reason = format('%s: moved to %s%s', why, to_char(day, 'Dy Mon DD'), case when cardinality(skipped) > 0 then ' (' || array_to_string(skipped, '; ') || ')' else '' end),
      updated_at = now(), history = history || public.followup_event('rescheduled', format('%s: moved to %s', why, to_char(day, 'Dy Mon DD, YYYY')))
    where id = f.id;
end;
$$;

-- The send step for first emails: as before, plus the slots of approved follow-ups due within the next 24 hours are
-- kept for them, so first emails cannot use up the daily limit the follow-ups need. Follow-ups are never sent here.
create or replace function public.claim_message(message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid)
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  msg public.messages;
  sent_today integer;
  sending_limit integer;
  counted_from timestamptz;
  conflict text;
  reserved integer;
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('send:' || current_owner::text, 0));
  select * into msg from public.messages m where m.id = message_id and m.owner_id = current_owner for update;
  if not found then raise exception 'Message not found'; end if;
  if msg.sequence_step > 0 then raise exception 'Follow-ups are sent automatically at their scheduled time'; end if;
  if msg.status <> 'approved' or msg.approved_at is null then raise exception 'Message is not approved'; end if;
  if exists(select 1 from public.suppressions s where s.owner_id = current_owner and s.email = msg.to_email) then
    raise exception 'Recipient is suppressed';
  end if;
  if exists(select 1 from public.businesses b where b.owner_id = current_owner and b.id = msg.business_id
      and b.review_status in ('do_not_contact','poor_fit')) then
    raise exception 'Business is excluded from outreach';
  end if;
  select public.outreach_conflict(msg.business_id, msg.to_email, msg.id, 'send') into conflict;
  if conflict is not null then raise exception 'Not sent: %', conflict; end if;
  select coalesce(os.daily_limit, 20), greatest(now() - interval '24 hours', coalesce(os.count_sends_from, '-infinity'))
    into sending_limit, counted_from from public.owner_settings os where os.owner_id = current_owner;
  sending_limit := coalesce(sending_limit, 20);
  counted_from := coalesce(counted_from, now() - interval '24 hours');
  select count(*) into sent_today from public.messages m where m.owner_id = current_owner
    and m.status in ('sending','sent') and coalesce(m.sent_at, now()) > counted_from;
  if sent_today >= sending_limit then raise exception 'Daily sending limit reached'; end if;
  select count(*) into reserved from public.followups f join public.owner_settings os on os.owner_id = f.owner_id
    where f.owner_id = current_owner and f.status = 'approved' and os.followups_enabled and os.followups_sending = 'live'
      and f.window_end > now() and f.window_start < now() + interval '24 hours';
  if sent_today + reserved >= sending_limit then
    raise exception 'Daily sending limit reached (% kept for follow-ups due today)', reserved;
  end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending' where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token;
end;
$$;

-- ---------- The scheduled job (scheduler key) ----------

-- Follow-ups in their sending window now (at most 2 per run), after moving the ones whose window passed.
create function public.scheduler_followups_due(scheduler_key text)
returns table (followup_id uuid, message_id uuid, step smallint, to_email text, subject text, body text, unsubscribe_token uuid,
               root_message_id uuid, root_thread text, root_gmail_message text, website_verdict text, business_name text,
               mode text, gmail_address text, gmail_token text, sender_name text, sender_business text, postal_address text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  target record;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and followups_enabled and followups_sending <> 'off') then return; end if;
  for target in select id, status from public.followups where owner_id = owner and status in ('drafted', 'approved') and window_end <= now() loop
    perform public.roll_followup_forward(target.id, case target.status when 'drafted' then 'Waiting for your approval'
      else 'Missed its sending window (the scheduled job did not reach it in time)' end);
  end loop;
  return query
    select f.id, m.id, f.step, m.to_email, m.subject, m.body, m.unsubscribe_token, r.id, r.gmail_thread_id, r.gmail_message_id,
           b.website_verdict, b.name, os.followups_sending, os.gmail_address, os.gmail_token, os.sender_name, os.business_name, os.postal_address
    from public.followups f
    join public.messages m on m.id = f.message_id
    join public.messages r on r.id = f.root_message_id
    join public.businesses b on b.id = f.business_id
    join public.owner_settings os on os.owner_id = f.owner_id
    where f.owner_id = owner and f.status = 'approved' and m.status = 'approved'
      and f.window_start <= now() and now() < f.window_end
    order by f.window_start limit 2;
end;
$$;

-- A follow-up that cannot go out this time (Gmail could not be read, Gmail asked to slow down...): it stays approved
-- and is tried again on the next run while its window is open, otherwise moved to the next sending day.
create function public.scheduler_postpone_followup(scheduler_key text, target uuid, why text) returns void
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.followups set reason = 'Postponed: ' || why, updated_at = now(),
      history = case when reason is distinct from 'Postponed: ' || why then history || public.followup_event('postponed', why) else history end
    where id = target and owner_id = owner and status = 'approved';
end;
$$;

-- What the check of the first email's conversation found: a reply, a bounce or an unsubscribe ends the follow-ups.
create function public.scheduler_record_thread_state(scheduler_key text, target_root uuid, state text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  root public.messages;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  select * into root from public.messages where id = target_root and owner_id = owner;
  if not found then return; end if;
  if state = 'replied' or state = 'unsubscribed' then
    perform set_config('leadhunter.send', 'on', true);
    update public.messages set replied_at = coalesce(replied_at, now()) where id = root.id;
  end if;
  if state = 'unsubscribed' then
    insert into public.suppressions (owner_id, email, reason) values (owner, lower(root.to_email), 'unsubscribed') on conflict do nothing;
    update public.businesses set review_status = 'do_not_contact' where id = root.business_id;
  elsif state = 'bounced' then
    insert into public.suppressions (owner_id, email, reason) values (owner, lower(root.to_email), 'bounced') on conflict do nothing;
  end if;
end;
$$;

-- The final locked check, at the moment of sending (or of the dry run). Returns 'claimed' (with the app's label for
-- this email), 'dry_run', or 'skip' with the reason.
create function public.scheduler_claim_followup(scheduler_key text, target uuid, dry_run boolean)
returns table (outcome text, label text, detail text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  f public.followups;
  msg public.messages;
  root public.messages;
  lead public.businesses;
  settings public.owner_settings;
  conflict text;
  sent_today integer;
  new_label text;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('send:' || owner::text, 0));
  select * into f from public.followups where id = target and owner_id = owner for update;
  if not found or f.status <> 'approved' then return query select 'skip', null::text, 'not approved any more'; return; end if;
  select * into msg from public.messages where id = f.message_id for update;
  select * into root from public.messages where id = f.root_message_id;
  select * into lead from public.businesses where id = f.business_id;
  select * into settings from public.owner_settings where owner_id = owner;
  if not settings.followups_enabled or settings.followups_sending = 'off' then return query select 'skip', null::text, 'follow-ups are switched off'; return; end if;
  if msg.status <> 'approved' then return query select 'skip', null::text, 'its email is not approved'; return; end if;
  if not (f.window_start <= now() and now() < f.window_end) then return query select 'skip', null::text, 'outside its sending window'; return; end if;
  if root.replied_at is not null then
    perform public.cancel_followups(f.business_id, 'They replied');
    return query select 'skip', null::text, 'they replied'; return;
  end if;
  if exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = lower(msg.to_email)) then
    perform public.cancel_followups(f.business_id, 'Their address is on the suppression list');
    return query select 'skip', null::text, 'suppressed'; return;
  end if;
  if lead.review_status in ('do_not_contact', 'poor_fit') or lead.website_verdict = 'owned' then
    perform public.cancel_followups(f.business_id, 'This business is excluded from outreach');
    return query select 'skip', null::text, 'excluded'; return;
  end if;
  select public.outreach_conflict(f.business_id, msg.to_email, msg.id, 'send') into conflict;
  if conflict is not null then
    update public.followups set status = 'skipped', reason = 'Not sent: ' || conflict, updated_at = now(),
        history = history || public.followup_event('skipped', 'Not sent: ' || conflict) where id = f.id;
    return query select 'skip', null::text, conflict; return;
  end if;
  select count(*) into sent_today from public.messages m where m.owner_id = owner and m.status in ('sending', 'sent')
    and coalesce(m.sent_at, now()) > greatest(now() - interval '24 hours', coalesce(settings.count_sends_from, '-infinity'));
  if sent_today >= coalesce(settings.daily_limit, 20) then
    perform public.roll_followup_forward(f.id, 'Daily sending limit reached');
    return query select 'skip', null::text, 'daily limit reached'; return;
  end if;
  if dry_run then
    if not exists (select 1 from jsonb_array_elements(f.history) e where e->>'event' = 'dry run' and e->>'detail' like to_char(f.scheduled_date, 'YYYY-MM-DD') || '%') then
      update public.followups set updated_at = now(), history = history || public.followup_event('dry run',
          to_char(f.scheduled_date, 'YYYY-MM-DD') || ': would have been sent now to ' || msg.to_email || ' (dry run: nothing sent)') where id = f.id;
    end if;
    return query select 'dry_run', null::text, 'would send now'; return;
  end if;
  new_label := 'fu-' || gen_random_uuid();
  perform set_config('leadhunter.send', 'on', true);
  update public.messages set status = 'sending', app_label = new_label where id = msg.id;
  update public.followups set status = 'sending', updated_at = now(), history = history || public.followup_event('sending', null) where id = f.id;
  return query select 'claimed', new_label, null::text;
end;
$$;

-- Records what Gmail did. delivered: sent. Otherwise 'retry' (Gmail asked to slow down: back to approved) or 'failed'
-- (Gmail refused it: not retried, shown on the calendar).
create function public.scheduler_finish_followup(scheduler_key text, target uuid, result text, gmail_message text, gmail_thread text, failure text)
returns void
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  f public.followups;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  select * into f from public.followups where id = target and owner_id = owner for update;
  if not found or f.status not in ('sending', 'needs_decision') then return; end if;
  perform set_config('leadhunter.send', 'on', true);
  if result = 'delivered' then
    update public.messages set status = 'sent', sent_at = now(), gmail_message_id = gmail_message, gmail_thread_id = gmail_thread, error = null
      where id = f.message_id and status = 'sending';
  elsif result = 'retry' then
    update public.messages set status = 'approved', error = left(failure, 500) where id = f.message_id and status = 'sending';
    update public.followups set status = 'approved', reason = 'Postponed: ' || left(failure, 200), updated_at = now(),
        history = history || public.followup_event('postponed', left(failure, 200)) where id = f.id;
  else
    update public.messages set status = 'failed', error = left(failure, 500) where id = f.message_id and status = 'sending';
    update public.followups set status = 'skipped', reason = 'Gmail refused it (not retried): ' || left(failure, 200), updated_at = now(),
        history = history || public.followup_event('failed', left(failure, 200)) where id = f.id;
  end if;
end;
$$;

-- Follow-ups whose result was not recorded (claimed for sending more than 2 minutes ago): checked in Sent by label.
create function public.scheduler_unresolved_followups(scheduler_key text)
returns table (followup_id uuid, to_email text, label text, claimed_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query select f.id, m.to_email, m.app_label, f.updated_at from public.followups f join public.messages m on m.id = f.message_id
    where f.owner_id = owner and f.status = 'sending' and f.updated_at < now() - interval '2 minutes' order by f.updated_at limit 5;
end;
$$;

-- Not found in Sent after the search had time to catch up: never resent automatically; it waits for your decision.
create function public.scheduler_followup_needs_decision(scheduler_key text, target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.followups set status = 'needs_decision',
      reason = 'Its result was not recorded and it is not in your Sent folder. Check Gmail, then tell the app whether it was sent.',
      updated_at = now(), history = history || public.followup_event('needs decision', 'Result unknown: not resent automatically')
    where id = target and owner_id = owner and status = 'sending';
end;
$$;

-- Your Gmail address and stored login (still encrypted; only the app can decrypt it), for the sending job.
create function public.scheduler_gmail_login(scheduler_key text) returns table (gmail_address text, gmail_token text)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query select os.gmail_address, os.gmail_token from public.owner_settings os where os.owner_id = owner;
end;
$$;

-- ---------- Your actions (signed in) ----------

create function public.set_followups_sending(mode text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  if mode not in ('off', 'dry_run', 'live') then raise exception 'Unknown sending mode'; end if;
  update public.owner_settings set followups_sending = mode where owner_id = auth.uid();
end;
$$;

-- You checked Gmail: it was sent (recorded as sent), or it was not (back to approved for its next sending day).
create function public.resolve_followup(target uuid, was_sent boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare f public.followups := public.require_owner_of_followup(target);
begin
  if f.status <> 'needs_decision' then raise exception 'Nothing to decide for this follow-up'; end if;
  perform set_config('leadhunter.send', 'on', true);
  if was_sent then
    update public.messages set status = 'sent', sent_at = coalesce(sent_at, now()), error = 'Confirmed as sent by you' where id = f.message_id;
  else
    update public.messages set status = 'approved', error = 'Not sent (confirmed by you)' where id = f.message_id and status = 'sending';
    update public.followups set status = 'approved', reason = 'Confirmed not sent by you', updated_at = now(),
        history = history || public.followup_event('approved', 'You confirmed it was not sent') where id = f.id;
    perform public.roll_followup_forward(f.id, 'Confirmed not sent by you');
  end if;
end;
$$;

do $$
declare fn text;
begin
  execute 'revoke all on function public.roll_followup_forward(uuid, text) from public, anon, authenticated';
  foreach fn in array array['set_followups_sending(text)', 'resolve_followup(uuid, boolean)'] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
  foreach fn in array array['scheduler_followups_due(text)', 'scheduler_postpone_followup(text, uuid, text)',
                            'scheduler_record_thread_state(text, uuid, text)', 'scheduler_claim_followup(text, uuid, boolean)',
                            'scheduler_finish_followup(text, uuid, text, text, text, text)', 'scheduler_unresolved_followups(text)',
                            'scheduler_followup_needs_decision(text, uuid)', 'scheduler_gmail_login(text)'] loop
    execute format('revoke all on function public.%s from public', fn);
    execute format('grant execute on function public.%s to anon, authenticated', fn);
  end loop;
end;
$$;
