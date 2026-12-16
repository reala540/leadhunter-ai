-- Autopilot: one switch on Home that runs the whole pipeline on its own (find → deep research → draft → approve → send
-- → check replies and bounces), and the rules it follows:
--   * An address that bounced, could not be delivered or was refused by Gmail is never emailed again: it goes on the
--     suppression list, and every draft, queued email and follow-up to it is cancelled.
--   * Follow-ups only go to addresses that are still live (no bounce, no reply, no unsubscribe).
--   * New emails get the larger share of the daily limit: while first emails are waiting, follow-ups may use at most
--     followup_share percent of it (40% unless changed). With no first email waiting, follow-ups may use all of it.
--   * Telegram gets each piece of news once.
-- The scheduled job has no signed-in user. The functions below check its key, then act as the owner for the rest of
-- that one database call (scheduler_become), so the same rules and functions as the signed-in app apply.

alter table public.owner_settings
  add column autopilot boolean not null default false,
  add column followup_share integer not null default 40 check (followup_share between 0 and 100),
  add column autopilot_alerts jsonb not null default '{}';
alter table public.messages add column thread_checked_at timestamptz;
alter table public.businesses add column autopilot_skipped_at timestamptz, add column autopilot_skip_reason text;

alter table public.suppressions drop constraint suppressions_reason_check;
alter table public.suppressions add constraint suppressions_reason_check
  check (reason in ('unsubscribed', 'manual', 'bounced', 'complaint', 'undeliverable'));

-- ---------- Acting as the owner ----------

create function public.scheduler_become(scheduler_key text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  -- For the rest of this transaction only: auth.uid() is the owner.
  perform set_config('request.jwt.claim.sub', owner::text, true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', owner, 'role', 'authenticated')::text, true);
  return owner;
end;
$$;
revoke all on function public.scheduler_become(text) from public, anon, authenticated;

-- ---------- Dead addresses ----------

-- An address put on the suppression list (bounce, undeliverable, unsubscribe, your own) gets nothing more: its drafts
-- and queued emails are cancelled (its follow-ups already are, by suppressions_followups).
create function public.messages_on_suppression() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.messages set status = 'cancelled', error = case new.reason
      when 'bounced' then 'Not sent: the address bounced'
      when 'undeliverable' then 'Not sent: the address could not be delivered to'
      when 'unsubscribed' then 'Not sent: they unsubscribed'
      else 'Not sent: the address is on the suppression list' end
    where owner_id = new.owner_id and lower(to_email) = new.email and status in ('draft', 'approved');
  return new;
end;
$$;
create trigger suppressions_messages after insert on public.suppressions
  for each row execute function public.messages_on_suppression();

-- An email Gmail refused ("failed": never accepted, such as an invalid or non-existent address) puts its address on the
-- suppression list. Problems on our side (login, limits, connection) never do: those go back to the queue instead.
create function public.undeliverable_failure(failure text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(failure, '') !~* '(daily|rate.?limit|quota|too many|login|token|unauthori[sz]ed|forbidden|time.?out|timed out|network|connection|HTTP 5[0-9][0-9]|try again|scheduled job)';
$$;
create function public.messages_on_failure() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'failed' and old.status = 'sending' and public.undeliverable_failure(new.error) then
    insert into public.suppressions (owner_id, email, reason) values (new.owner_id, lower(new.to_email), 'undeliverable')
      on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger messages_undeliverable after update of status on public.messages
  for each row execute function public.messages_on_failure();

-- Emails that already failed that way: their addresses are not emailed again either.
insert into public.suppressions (owner_id, email, reason)
  select distinct m.owner_id, lower(m.to_email), 'undeliverable' from public.messages m
  where m.status = 'failed' and m.gmail_message_id is null and public.undeliverable_failure(m.error)
    and length(m.to_email) between 3 and 320
  on conflict do nothing;

-- ---------- New emails first ----------

-- Follow-ups sent (or being sent) in the last 24 hours, counted like sends_counted.
create function public.followups_counted(target_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(*)::integer from public.messages m
  where m.owner_id = target_owner and m.sequence_step > 0 and m.status in ('sending', 'sent')
    and coalesce(case when m.status = 'sent' then m.sent_at else m.claimed_at end, '-infinity') > greatest(now() - interval '24 hours',
          coalesce((select os.count_sends_from from public.owner_settings os where os.owner_id = target_owner), '-infinity'));
$$;
-- How many follow-ups may go out in 24 hours: followup_share percent of the daily limit while first emails are waiting
-- (approved), otherwise the whole limit.
create function public.followup_cap(target_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select case when exists (select 1 from public.messages m where m.owner_id = target_owner and m.sequence_step = 0 and m.status = 'approved')
    then floor(coalesce(os.daily_limit, 50) * os.followup_share / 100.0)::integer else coalesce(os.daily_limit, 50) end
  from public.owner_settings os where os.owner_id = target_owner;
$$;
revoke all on function public.followups_counted(uuid) from public, anon;
revoke all on function public.followup_cap(uuid) from public, anon;
grant execute on function public.followups_counted(uuid) to authenticated;
grant execute on function public.followup_cap(uuid) to authenticated;

-- Slots kept for follow-ups due today: never more than their share, so first emails get the rest.
create or replace function public.followup_slots_kept(target_owner uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select least(count(*)::integer, greatest(coalesce(public.followup_cap(target_owner), 0) - public.followups_counted(target_owner), 0))
  from public.followups f join public.owner_settings os on os.owner_id = f.owner_id
  where f.owner_id = target_owner and f.status = 'approved' and os.followups_enabled and os.followups_sending = 'live'
    and f.window_end > now() and f.window_start < now() + interval '24 hours';
$$;

-- Fix: the due follow-ups were limited by a column of the query (os.per_run_limit), which PostgreSQL refuses ("argument
-- of LIMIT must not contain variables"), so since Dec 5 every run failed and no follow-up was sent. Same function, with
-- the per-run number read first.
create or replace function public.scheduler_followups_due(scheduler_key text, how_many integer)
returns table (followup_id uuid, message_id uuid, step smallint, to_email text, subject text, body text, unsubscribe_token uuid,
               root_message_id uuid, root_thread text, root_gmail_message text, website_verdict text, business_name text,
               mode text, gmail_address text, gmail_token text, sender_name text, sender_business text, postal_address text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  target record;
  per_run integer;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and followups_enabled and followups_sending <> 'off') then return; end if;
  select os.per_run_limit into per_run from public.owner_settings os where os.owner_id = owner;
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
    order by f.window_start, f.id limit least(greatest(how_many, 0), coalesce(per_run, 30));
end;
$$;

-- Follow-ups: the same final check as before, plus their share of the daily limit.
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
  -- New emails come first: while first emails wait, follow-ups use at most their share of the daily limit.
  if public.followups_counted(owner) >= coalesce(public.followup_cap(owner), 0) then
    perform public.roll_followup_forward(f.id, 'New emails come first: the follow-ups'' share of the daily limit is used');
    return query select 'skip', null::text, 'follow-up share of the daily limit reached'; return;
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

-- ---------- Autopilot settings ----------

-- Home → Autopilot. On: finds, drafts, approves (all countries, as "Confirm & approve all" does) and sends on its own,
-- follow-ups included. Off: finding, drafting, automatic approval and automatic sending of first emails stop.
create function public.set_autopilot(enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  if enabled then
    update public.owner_settings set autopilot = true, auto_approve = true, auto_send = true, followups_enabled = true,
        followups_sending = 'live', autopilot_alerts = '{}' where owner_id = auth.uid();
  else
    update public.owner_settings set autopilot = false, auto_approve = false, auto_send = false where owner_id = auth.uid();
  end if;
end;
$$;
revoke all on function public.set_autopilot(boolean) from public, anon;
grant execute on function public.set_autopilot(boolean) to authenticated;

-- Telegram news once: true the first time in `hours` hours that this alert is raised.
create function public.scheduler_alert_once(scheduler_key text, alert text, hours integer) returns boolean
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.owner_settings set autopilot_alerts = autopilot_alerts || jsonb_build_object(left(alert, 60), now())
    where owner_id = owner and coalesce((autopilot_alerts->>left(alert, 60))::timestamptz, '-infinity') < now() - make_interval(hours => hours);
  return found;
end;
$$;

-- ---------- Find ----------

-- New businesses to save as leads (the same as Find businesses → Only new, with an email, prospects), but only while
-- the pipeline is short: fewer than two days of your daily limit waiting to be researched, drafted or sent.
create function public.scheduler_places_to_save(scheduler_key text, how_many integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  settings public.owner_settings;
  waiting integer;
  wanted integer;
  found_places jsonb;
begin
  select * into settings from public.owner_settings where owner_id = owner;
  if not coalesce(settings.autopilot, false) then return null; end if;
  select count(*) into waiting from public.businesses b
    where b.owner_id = owner and b.stage = 'prospect' and b.review_status not in ('poor_fit', 'do_not_contact')
      and b.website_verdict <> 'owned' and b.autopilot_skipped_at is null
      and (b.email is not null or exists (select 1 from public.business_contacts c where c.owner_id = owner and c.business_id = b.id
        and c.kind = 'email' and c.status <> 'rejected'))
      and not exists (select 1 from public.messages m where m.owner_id = owner and m.business_id = b.id and m.status in ('sending', 'sent', 'cancelled', 'failed'))
      and (b.research_at is null or b.review_status = 'qualified');
  wanted := least(greatest(how_many, 0), greatest(2 * coalesce(settings.daily_limit, 50) - waiting, 0));
  if wanted = 0 then return jsonb_build_object('places', '[]'::jsonb, 'datasets', '[]'::jsonb, 'waiting', waiting); end if;
  select coalesce(jsonb_agg(to_jsonb(p)), '[]') into found_places from (
    select p.id, p.dataset_id, p.source, p.source_id, p.source_url, p.identity, p.name, p.category, p.country, p.subdivision_code,
           p.subdivision_name, p.county_name, p.city_id, p.city_name, p.address, p.phone, p.email, p.website, p.website_status, p.observed_at,
           p.overture_name, p.overture_websites, p.overture_socials, p.overture_status, p.overture_checked_at, p.web_status, p.web_url,
           p.web_reason, p.web_checked_at, p.prospect_status, p.overture_phones, p.overture_emails, p.has_email, p.contact_rank,
           p.web_improvements, p.research_status, p.research_url, p.research_note, p.research_at, p.research_requested_at
    from public.new_places p
    join public.datasets d on d.id = p.dataset_id and d.status = 'active'
    where p.has_email and p.prospect_status in ('likely_prospect', 'social_only', 'broken_website')
      and p.research_status is distinct from 'website'
    order by p.contact_rank, p.prospect_rank, p.name, p.id
    limit wanted) p;
  return jsonb_build_object('places', found_places, 'waiting', waiting, 'datasets', (
    select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'source', d.source, 'region', d.region, 'region_name', d.region_name,
      'status', d.status, 'record_count', d.record_count, 'source_timestamp', d.source_timestamp, 'license', d.license,
      'attribution', d.attribution, 'started_at', d.started_at, 'finished_at', d.finished_at, 'error', d.error)), '[]')
    from public.datasets d where d.id in (select (x->>'dataset_id')::uuid from jsonb_array_elements(found_places) x)));
end;
$$;

-- Saves them (the same import as "Save selected as leads") and returns the saved leads.
create function public.scheduler_save_places(scheduler_key text, groups jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  jobs jsonb;
begin
  if not exists (select 1 from public.owner_settings where owner_id = owner and autopilot) then return null; end if;
  jobs := public.import_stored_groups(groups);
  return jsonb_build_object('jobs', jobs, 'leads', (
    select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'identity', b.identity, 'website_verdict', b.website_verdict,
      'review_status', b.review_status)), '[]')
    from public.businesses b where b.owner_id = owner and b.identity in (
      select r->>'identity' from jsonb_array_elements(groups) g, jsonb_array_elements(g->'records') r)));
end;
$$;

-- Their evidence (overnight check, deep-research result, every listed contact), as "Save selected as leads" does, then
-- deep research is queued for those not researched yet. Returns how many were queued.
create function public.scheduler_save_evidence(scheduler_key text, changes jsonb, contacts jsonb, checks jsonb, identities text[])
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  queued integer := 0;
  targets uuid[];
begin
  if jsonb_array_length(coalesce(changes, '[]')) > 0 then perform public.apply_lead_verdicts(changes); end if;
  insert into public.business_contacts (owner_id, business_id, kind, value, source, source_url)
    select owner, x.business_id, x.kind, x.value, x.source, x.source_url
    from jsonb_to_recordset(coalesce(contacts, '[]')) as x(business_id uuid, kind text, value text, source text, source_url text)
    where exists (select 1 from public.businesses b where b.owner_id = owner and b.id = x.business_id)
    on conflict (owner_id, business_id, kind, value) do nothing;
  insert into public.verification_checks (owner_id, business_id, kind, method, url, verdict, reasoning, signals)
    select owner, x.business_id, x.kind, x.method, x.url, x.verdict, x.reasoning, coalesce(x.signals, '{}')
    from jsonb_to_recordset(coalesce(checks, '[]')) as x(business_id uuid, kind text, method text, url text, verdict text, reasoning text, signals jsonb)
    where exists (select 1 from public.businesses b where b.owner_id = owner and b.id = x.business_id);
  perform public.repair_lead_evidence();
  select array_agg(b.id) into targets from public.businesses b
    where b.owner_id = owner and b.identity = any(coalesce(identities, '{}')) and b.research_at is null and b.stage = 'prospect';
  if targets is not null then queued := public.request_research('{}', targets); end if;
  return queued;
end;
$$;

-- ---------- Draft ----------

-- Researched, qualified leads with an email and no email yet, with the facts the writer needs. Leads that cannot be
-- drafted (no address, already contacted elsewhere, an official website found, nothing to pitch) are set aside with
-- the reason, so they are not looked at again (until they are researched again).
create function public.scheduler_draft_candidates(scheduler_key text, how_many integer)
returns table (business_id uuid, name text, city text, category text, verdict text, verified_website text, website text,
               verified_at timestamptz, email text, improvements text[], sender_name text, sender_business text, offer text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  settings public.owner_settings;
  lead public.businesses;
  address text;
  reason text;
  found_list text[];
  official text;
  given integer := 0;
begin
  select * into settings from public.owner_settings where owner_id = owner;
  if not coalesce(settings.autopilot, false) then return; end if;
  for lead in select b.* from public.businesses b
    where b.owner_id = owner and b.stage = 'prospect' and b.review_status = 'qualified' and b.research_at is not null
      and b.website_verdict <> 'owned' and (b.autopilot_skipped_at is null or b.autopilot_skipped_at < b.research_at)
      and not exists (select 1 from public.messages m where m.owner_id = owner and m.business_id = b.id
        and m.status in ('draft', 'approved', 'sending', 'sent'))
    order by b.research_at, b.id limit greatest(how_many, 0) * 3
  loop
    exit when given >= how_many;
    reason := null; official := null; found_list := null;
    select c.value into address from public.business_contacts c
      where c.owner_id = owner and c.business_id = lead.id and c.kind = 'email' and c.status in ('confirmed', 'corroborated', 'source_listed')
      order by array_position(array['confirmed', 'corroborated', 'source_listed'], c.status), c.observed_at limit 1;
    if address is null and lower(trim(coalesce(lead.email, ''))) ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
       and not exists (select 1 from public.business_contacts c where c.owner_id = owner and c.business_id = lead.id and c.kind = 'email') then
      address := lower(trim(lead.email));
      insert into public.business_contacts (owner_id, business_id, kind, value, source) values (owner, lead.id, 'email', address, 'listing')
        on conflict do nothing;
    end if;
    if address is null then reason := 'no email address';
    elsif exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = lower(address)) then reason := 'address on the suppression list';
    else
      reason := public.outreach_conflict(lead.id, address, null, 'draft');
      if reason is null then
        select v.verdict into official from public.verification_checks v
          where v.owner_id = owner and v.business_id = lead.id and v.kind = 'manual'
            and v.verdict in ('official_website', 'not_official', 'social_or_directory', 'no_official_found')
          order by v.checked_at desc limit 1;
        if official is null then
          select v.verdict into official from public.verification_checks v
            where v.owner_id = owner and v.business_id = lead.id and v.method = 'deep_research'
              and v.verdict in ('official_website', 'not_official', 'social_or_directory', 'no_official_found')
            order by v.checked_at desc limit 1;
        end if;
        if official = 'official_website' then reason := 'has an official website'; end if;
      end if;
      if reason is null and lead.website_verdict = 'upgrade' then
        select array(select jsonb_array_elements_text(v.signals->'improvements') limit 5) into found_list from public.verification_checks v
          where v.owner_id = owner and v.business_id = lead.id and v.verdict = 'upgrade' order by v.checked_at desc limit 1;
        if coalesce(cardinality(found_list), 0) = 0 then reason := 'no specific improvement is recorded for this website-upgrade lead'; end if;
      end if;
    end if;
    if reason is not null then
      update public.businesses set autopilot_skipped_at = now(), autopilot_skip_reason = left(reason, 200) where id = lead.id;
      continue;
    end if;
    given := given + 1;
    business_id := lead.id; name := lead.name; city := lead.city; category := lead.category; verdict := lead.website_verdict;
    verified_website := lead.verified_website; website := lead.website; verified_at := lead.verified_at; email := address;
    improvements := found_list; sender_name := settings.sender_name; sender_business := settings.business_name; offer := settings.offer;
    return next;
  end loop;
end;
$$;

-- Saves the drafts written by the scheduled job (the same final checks as Draft emails). Returns how many were saved.
create function public.scheduler_save_drafts(scheduler_key text, drafts jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  item jsonb;
  target uuid;
  address text;
  saved integer := 0;
begin
  if not exists (select 1 from public.owner_settings where owner_id = owner and autopilot) then return 0; end if;
  for item in select * from jsonb_array_elements(coalesce(drafts, '[]')) loop
    target := (item->>'business_id')::uuid;
    address := lower(trim(item->>'email'));
    continue when not exists (select 1 from public.businesses b where b.owner_id = owner and b.id = target and b.stage = 'prospect'
      and b.review_status not in ('poor_fit', 'do_not_contact'));
    continue when exists (select 1 from public.messages m where m.owner_id = owner and m.business_id = target
      and m.status in ('draft', 'approved', 'sending', 'sent'));
    continue when exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = address);
    continue when public.outreach_conflict(target, address, null, 'draft') is not null;
    continue when coalesce(length(item->>'subject'), 0) = 0 or coalesce(length(item->>'body'), 0) = 0;
    begin
      insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
        values (owner, target, address, left(item->>'subject', 300), item->>'body', coalesce(item->>'generated_by', 'template'));
      saved := saved + 1;
    exception when unique_violation then null;
    end;
  end loop;
  return saved;
end;
$$;

-- ---------- Check replies and bounces ----------

-- Conversations to check for replies, bounces and unsubscribes: emails sent in the last 60 days that have no reply
-- yet, least recently checked first. Each is marked as checked.
create function public.scheduler_threads_to_check(scheduler_key text, how_many integer)
returns table (message_id uuid, to_email text, thread_id text, business_name text)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and (autopilot or auto_send)) then return; end if;
  perform set_config('leadhunter.send', 'on', true);
  return query
    with picked as (
      select m.id from public.messages m
      where m.owner_id = owner and m.status = 'sent' and m.sequence_step = 0 and m.gmail_thread_id is not null
        and m.replied_at is null and m.sent_at > now() - interval '60 days'
        and not exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = lower(m.to_email))
      order by m.thread_checked_at nulls first, m.sent_at
      limit least(greatest(how_many, 0), 100)
      for update skip locked
    ), marked as (
      update public.messages m set thread_checked_at = now() from picked where m.id = picked.id
      returning m.id, m.to_email, m.gmail_thread_id, m.business_id
    )
    select marked.id, marked.to_email, marked.gmail_thread_id, b.name from marked join public.businesses b on b.id = marked.business_id;
end;
$$;

-- Records what was found: replies, unsubscribes and bounces (in the conversation, or bounce notices in the inbox for
-- an address you emailed). Returns only what is new, so each is reported once.
create function public.scheduler_record_threads(scheduler_key text, results jsonb, bounced_addresses text[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  item jsonb;
  msg public.messages;
  lead_name text;
  addr text;
  replied jsonb := '[]';
  unsubscribed jsonb := '[]';
  bounced jsonb := '[]';
begin
  for item in select * from jsonb_array_elements(coalesce(results, '[]')) loop
    select * into msg from public.messages where id = (item->>'id')::uuid and owner_id = owner and status = 'sent';
    continue when not found;
    select b.name into lead_name from public.businesses b where b.id = msg.business_id;
    if item->>'state' = 'replied' and msg.replied_at is null then
      perform public.record_reply(msg.id);
      replied := replied || to_jsonb(coalesce(lead_name, msg.to_email));
    elsif item->>'state' = 'unsubscribed' then
      if msg.replied_at is null then perform public.record_reply(msg.id); end if;
      if public.scheduler_stop_emailing(scheduler_key, msg.to_email) then
        unsubscribed := unsubscribed || to_jsonb(coalesce(lead_name, msg.to_email));
      end if;
    elsif item->>'state' = 'bounced' then
      insert into public.suppressions (owner_id, email, reason) values (owner, lower(msg.to_email), 'bounced') on conflict do nothing;
      if found then bounced := bounced || to_jsonb(coalesce(lead_name, msg.to_email)); end if;
    end if;
  end loop;
  foreach addr in array coalesce(bounced_addresses, '{}') loop
    addr := lower(trim(addr));
    continue when not exists (select 1 from public.messages m where m.owner_id = owner and lower(m.to_email) = addr and m.status in ('sending', 'sent'));
    insert into public.suppressions (owner_id, email, reason) values (owner, addr, 'bounced') on conflict do nothing;
    if found then bounced := bounced || to_jsonb(addr); end if;
  end loop;
  return jsonb_build_object('replied', replied, 'unsubscribed', unsubscribed, 'bounced', bounced);
end;
$$;

-- ---------- Daily summary ----------

-- Once every 24 hours while Autopilot is on: what happened and what is waiting.
create function public.scheduler_autopilot_summary(scheduler_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  since timestamptz := now() - interval '24 hours';
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and autopilot) then return null; end if;
  if not public.scheduler_alert_once(scheduler_key, 'daily summary', 23) then return null; end if;
  return jsonb_build_object(
    'saved', (select count(*) from public.businesses where owner_id = owner and discovered_at > since),
    'researched', (select count(*) from public.businesses where owner_id = owner and research_at > since),
    'drafted', (select count(*) from public.messages where owner_id = owner and created_at > since),
    'approved', (select count(*) from public.messages where owner_id = owner and approved_at > since),
    'first_sent', (select count(*) from public.messages where owner_id = owner and status = 'sent' and sequence_step = 0 and sent_at > since),
    'followups_sent', (select count(*) from public.messages where owner_id = owner and status = 'sent' and sequence_step > 0 and sent_at > since),
    'replies', (select count(*) from public.messages where owner_id = owner and replied_at > since),
    'stopped', (select count(*) from public.suppressions where owner_id = owner and created_at > since),
    'drafts_waiting', (select count(*) from public.messages where owner_id = owner and status = 'draft'),
    'ready', (select count(*) from public.messages where owner_id = owner and status = 'approved' and sequence_step = 0),
    'followups_ready', (select count(*) from public.messages where owner_id = owner and status = 'approved' and sequence_step > 0),
    'daily_limit', (select daily_limit from public.owner_settings where owner_id = owner));
end;
$$;

do $$
declare fn text;
begin
  foreach fn in array array['scheduler_alert_once(text, text, integer)', 'scheduler_places_to_save(text, integer)',
                            'scheduler_save_places(text, jsonb)', 'scheduler_save_evidence(text, jsonb, jsonb, jsonb, text[])',
                            'scheduler_draft_candidates(text, integer)', 'scheduler_save_drafts(text, jsonb)',
                            'scheduler_threads_to_check(text, integer)', 'scheduler_record_threads(text, jsonb, text[])',
                            'scheduler_autopilot_summary(text)'] loop
    execute format('revoke all on function public.%s from public', fn);
    execute format('grant execute on function public.%s to anon, authenticated', fn);
  end loop;
end;
$$;
