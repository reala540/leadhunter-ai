-- Unblocks "Ready to send" and adds automatic daily sending of approved first emails.
--
-- The bug: the daily limit counted every email in "sending" as sent *now* (coalesce(sent_at, now())), however old it
-- was. A first email whose result was never recorded (the page closed or Cloudflare stopped the request mid-send) stayed
-- in "sending" for good and used up a slot of every future day. With enough of them every send was refused with
-- "Daily sending limit reached", while the Emails page (which counted only emails with a sent time) still showed slots
-- left. Nothing ever moved such an email on: only follow-ups had a recovery step.
--
-- Now:
-- * an email is counted from the moment it was claimed for sending (claimed_at), so one stuck in "sending" uses one
--   slot for 24 hours, not forever (older ones, from before this change, have no claim time and are not counted);
-- * every first email carries the app's label (as follow-ups already did), so one whose result was not recorded can be
--   found in Gmail Sent and recorded as sent, or put back in the queue when it is not there: never sent twice;
-- * the scheduled job (every 15 minutes) can send approved first emails itself, up to your daily limit, when you
--   switch on "Send automatically" in Settings. Nothing is sent automatically until you do.

alter table public.messages add column claimed_at timestamptz;
alter table public.owner_settings add column auto_send boolean not null default false;

-- Emails counted against the daily limit: sent ones by when they were sent, ones being sent by when they were claimed.
create function public.sends_counted(target_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.messages m
  where m.owner_id = target_owner and m.status in ('sending', 'sent')
    and coalesce(case when m.status = 'sent' then m.sent_at else m.claimed_at end, '-infinity') > greatest(now() - interval '24 hours',
          coalesce((select os.count_sends_from from public.owner_settings os where os.owner_id = target_owner), '-infinity'));
$$;
revoke all on function public.sends_counted(uuid) from public, anon;
grant execute on function public.sends_counted(uuid) to authenticated;

-- Slots kept for approved follow-ups due within the next 24 hours (only while follow-ups are sent for real).
create function public.followup_slots_kept(target_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.followups f join public.owner_settings os on os.owner_id = f.owner_id
  where f.owner_id = target_owner and f.status = 'approved' and os.followups_enabled and os.followups_sending = 'live'
    and f.window_end > now() and f.window_start < now() + interval '24 hours';
$$;
revoke all on function public.followup_slots_kept(uuid) from public, anon;
grant execute on function public.followup_slots_kept(uuid) to authenticated;

-- ---------- The send steps for first emails, shared by "Send" (signed in) and the scheduled job ----------

create function public.claim_first_email(target_owner uuid, message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid, label text)
language plpgsql security definer set search_path = '' as $$
declare
  msg public.messages;
  sending_limit integer;
  sent_today integer;
  reserved integer;
  conflict text;
  new_label text := 'fe-' || gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtextextended('send:' || target_owner::text, 0));
  select * into msg from public.messages m where m.id = message_id and m.owner_id = target_owner for update;
  if not found then raise exception 'Message not found'; end if;
  if msg.sequence_step > 0 then raise exception 'Follow-ups are sent automatically at their scheduled time'; end if;
  if msg.status <> 'approved' or msg.approved_at is null then raise exception 'Message is not approved'; end if;
  if exists(select 1 from public.suppressions s where s.owner_id = target_owner and s.email = lower(msg.to_email)) then
    raise exception 'Recipient is suppressed';
  end if;
  if exists(select 1 from public.businesses b where b.owner_id = target_owner and b.id = msg.business_id
      and b.review_status in ('do_not_contact','poor_fit')) then
    raise exception 'Business is excluded from outreach';
  end if;
  select public.outreach_conflict(msg.business_id, msg.to_email, msg.id, 'send') into conflict;
  if conflict is not null then raise exception 'Not sent: %', conflict; end if;
  select coalesce((select os.daily_limit from public.owner_settings os where os.owner_id = target_owner), 50) into sending_limit;
  sent_today := public.sends_counted(target_owner);
  if sent_today >= sending_limit then raise exception 'Daily sending limit reached (% of %)', sent_today, sending_limit; end if;
  reserved := public.followup_slots_kept(target_owner);
  if sent_today + reserved >= sending_limit then
    raise exception 'Daily sending limit reached (% sent, % kept for follow-ups due today, limit %)', sent_today, reserved, sending_limit;
  end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending', claimed_at = now(), app_label = new_label, error = null where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token, new_label;
end;
$$;

create function public.finish_first_email(target_owner uuid, message_id uuid, delivered boolean, gmail_message text, gmail_thread text,
                                          failure text) returns void
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = case when delivered then 'sent' else 'failed' end,
      sent_at = case when delivered then now() else null end,
      gmail_message_id = gmail_message, gmail_thread_id = gmail_thread, error = left(failure, 500)
    where m.id = message_id and m.owner_id = target_owner and m.status = 'sending'
    returning m.business_id into target;
  if target is null then raise exception 'Message is not being sent'; end if;
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (target_owner, target, 'outreach', jsonb_build_object('message', message_id, 'delivered', delivered));
  if delivered then
    update public.businesses set stage = 'contacted' where owner_id = target_owner and id = target and stage = 'prospect';
  end if;
end;
$$;

create function public.release_first_email(target_owner uuid, message_id uuid, failure text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('leadhunter.send', 'on', true);
  update public.messages set status = 'approved', claimed_at = null, error = left(failure, 500)
    where id = message_id and owner_id = target_owner and status = 'sending' and gmail_message_id is null;
end;
$$;

-- First emails whose result was not recorded (claimed more than 2 minutes ago, or before claim times were kept).
create function public.stuck_first_emails_of(target_owner uuid)
returns table (message_id uuid, to_email text, label text, claimed_at timestamptz, approved_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select m.id, m.to_email, m.app_label, m.claimed_at, m.approved_at from public.messages m
  where m.owner_id = target_owner and m.status = 'sending' and m.sequence_step = 0 and m.gmail_message_id is null
    and coalesce(m.claimed_at, '-infinity') < now() - interval '2 minutes'
  order by m.claimed_at nulls first limit 10;
$$;

-- What Gmail Sent showed for a stuck first email: found (recorded as sent, once) or not found (back in the queue: it was
-- never sent). A labelled email not found is only put back 15 minutes after it was claimed, so Gmail's search has
-- caught up; one from before labels (no claim time) was looked up by its address instead.
create function public.settle_first_email(target_owner uuid, message_id uuid, gmail_message text, gmail_thread text) returns text
language plpgsql security definer set search_path = '' as $$
declare msg public.messages;
begin
  select * into msg from public.messages where id = message_id and owner_id = target_owner and status = 'sending' and sequence_step = 0 for update;
  if not found then return 'gone'; end if;
  perform set_config('leadhunter.send', 'on', true);
  if gmail_message is not null then
    update public.messages set status = 'sent', sent_at = coalesce(claimed_at, now()), gmail_message_id = gmail_message,
        gmail_thread_id = gmail_thread, error = 'Found in Gmail Sent after its result was not recorded'
      where id = msg.id;
    insert into public.lead_events (owner_id, business_id, kind, detail)
      values (target_owner, msg.business_id, 'outreach', jsonb_build_object('message', msg.id, 'delivered', true, 'found_in_sent', true));
    update public.businesses set stage = 'contacted' where owner_id = target_owner and id = msg.business_id and stage = 'prospect';
    return 'sent';
  end if;
  if msg.claimed_at is not null and msg.claimed_at > now() - interval '15 minutes' then return 'wait'; end if;
  update public.messages set status = 'approved', claimed_at = null,
      error = 'Its result was not recorded and it is not in Gmail Sent, so it was put back in the queue'
    where id = msg.id;
  return 'queued';
end;
$$;

do $$
declare fn text;
begin
  foreach fn in array array['claim_first_email(uuid, uuid)', 'finish_first_email(uuid, uuid, boolean, text, text, text)',
                            'release_first_email(uuid, uuid, text)', 'stuck_first_emails_of(uuid)', 'settle_first_email(uuid, uuid, text, text)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
  end loop;
end $$;

-- ---------- Signed in ----------

drop function public.claim_message(uuid);
create function public.claim_message(message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid, label text)
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  return query select * from public.claim_first_email(auth.uid(), message_id);
end;
$$;

create or replace function public.finish_message(message_id uuid, delivered boolean, gmail_message text, gmail_thread text, failure text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform public.finish_first_email(auth.uid(), message_id, delivered, gmail_message, gmail_thread, failure);
end;
$$;

create or replace function public.release_message(message_id uuid, failure text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform public.release_first_email(auth.uid(), message_id, failure);
end;
$$;

create function public.stuck_first_emails()
returns table (message_id uuid, to_email text, label text, claimed_at timestamptz, approved_at timestamptz)
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  return query select * from public.stuck_first_emails_of(auth.uid());
end;
$$;

create function public.settle_stuck_first_email(message_id uuid, gmail_message text, gmail_thread text) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  return public.settle_first_email(auth.uid(), message_id, gmail_message, gmail_thread);
end;
$$;

do $$
declare fn text;
begin
  foreach fn in array array['claim_message(uuid)', 'finish_message(uuid, boolean, text, text, text)', 'release_message(uuid, text)',
                            'stuck_first_emails()', 'settle_stuck_first_email(uuid, text, text)'] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
end $$;

-- ---------- The scheduled job (scheduler key) ----------

-- The next approved first emails to send automatically (oldest approval first), or none while automatic sending is off.
create function public.scheduler_first_emails(scheduler_key text, how_many integer)
returns table (message_id uuid, to_email text, website_verdict text, sends_left integer)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  left_today integer;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and auto_send) then return; end if;
  select coalesce(os.daily_limit, 50) - public.sends_counted(owner) - public.followup_slots_kept(owner) into left_today
    from public.owner_settings os where os.owner_id = owner;
  if coalesce(left_today, 0) <= 0 then return; end if;
  return query select m.id, m.to_email, b.website_verdict, left_today from public.messages m join public.businesses b on b.id = m.business_id
    where m.owner_id = owner and m.status = 'approved' and m.sequence_step = 0
    order by m.approved_at, m.id limit least(greatest(how_many, 0), left_today);
end;
$$;

create function public.scheduler_sender(scheduler_key text)
returns table (gmail_address text, gmail_token text, sender_name text, business_name text, postal_address text, auto_send boolean)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query select os.gmail_address, os.gmail_token, os.sender_name, os.business_name, os.postal_address, os.auto_send
    from public.owner_settings os where os.owner_id = owner;
end;
$$;

create function public.scheduler_claim_message(scheduler_key text, message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid, label text)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query select * from public.claim_first_email(owner, message_id);
end;
$$;

create function public.scheduler_finish_message(scheduler_key text, message_id uuid, delivered boolean, gmail_message text, gmail_thread text,
                                                failure text) returns void
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  perform public.finish_first_email(owner, message_id, delivered, gmail_message, gmail_thread, failure);
end;
$$;

create function public.scheduler_release_message(scheduler_key text, message_id uuid, failure text) returns void
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  perform public.release_first_email(owner, message_id, failure);
end;
$$;

-- A first email whose claim was refused for good (already emailed, unsubscribed, excluded): out of the queue.
create function public.scheduler_cancel_message(scheduler_key text, message_id uuid, failure text) returns void
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.messages set status = 'cancelled', error = left(failure, 500)
    where id = message_id and owner_id = owner and status = 'approved' and sequence_step = 0;
end;
$$;

create function public.scheduler_stuck_first_emails(scheduler_key text)
returns table (message_id uuid, to_email text, label text, claimed_at timestamptz, approved_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query select * from public.stuck_first_emails_of(owner);
end;
$$;

create function public.scheduler_settle_first_email(scheduler_key text, message_id uuid, gmail_message text, gmail_thread text) returns text
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return public.settle_first_email(owner, message_id, gmail_message, gmail_thread);
end;
$$;

-- An "Unsubscribe" request found in the inbox by the scheduled job: never emailed again (same as the signed-in check).
create function public.scheduler_stop_emailing(scheduler_key text, address text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  addr text := lower(trim(address));
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.messages where owner_id = owner and lower(to_email) = addr and status in ('sending', 'sent')) then return false; end if;
  if exists (select 1 from public.suppressions where owner_id = owner and email = addr) then return false; end if;
  insert into public.suppressions (owner_id, email, reason) values (owner, addr, 'unsubscribed') on conflict do nothing;
  update public.businesses set review_status = 'do_not_contact'
    where owner_id = owner and id in (select business_id from public.messages where owner_id = owner and lower(to_email) = addr);
  update public.messages set status = 'cancelled' where owner_id = owner and lower(to_email) = addr and status in ('draft', 'approved');
  return true;
end;
$$;

do $$
declare fn text;
begin
  foreach fn in array array['scheduler_first_emails(text, integer)', 'scheduler_sender(text)', 'scheduler_claim_message(text, uuid)',
                            'scheduler_finish_message(text, uuid, boolean, text, text, text)', 'scheduler_release_message(text, uuid, text)',
                            'scheduler_cancel_message(text, uuid, text)', 'scheduler_stuck_first_emails(text)',
                            'scheduler_settle_first_email(text, uuid, text, text)', 'scheduler_stop_emailing(text, text)'] loop
    execute format('revoke all on function public.%s from public', fn);
    execute format('grant execute on function public.%s to anon, authenticated', fn);
  end loop;
end $$;

-- Follow-ups use the same count (a follow-up stuck in "sending" no longer uses a slot of every future day either) and
-- record when they were claimed.
create or replace function public.scheduler_claim_followup(scheduler_key text, target uuid, dry_run boolean)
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
  sent_today := public.sends_counted(owner);
  if sent_today >= coalesce(settings.daily_limit, 50) then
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
  update public.messages set status = 'sending', app_label = new_label, claimed_at = now() where id = msg.id;
  update public.followups set status = 'sending', updated_at = now(), history = history || public.followup_event('sending', null) where id = f.id;
  return query select 'claimed', new_label, null::text;
end;
$$;
