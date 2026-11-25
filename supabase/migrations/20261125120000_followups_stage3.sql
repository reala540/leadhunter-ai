-- Follow-ups, stage 3: the follow-up calendar and automatically prepared follow-up drafts. NOTHING IS SENT: the send
-- step refuses every follow-up until stage 4. Existing first emails work exactly as before.
--
-- Rules (as approved):
--   Follow-up 1: 7 calendar days after the first email (the business's local date), moved to the next local business day.
--   Follow-up 2: one calendar month after Follow-up 1 was actually sent, moved the same way.
--   After Follow-up 2 the sequence is closed for good. A reply, an unsubscribe, a bounce, Do Not Contact, Not a fit or a
--   website being found cancels whatever is still pending. A lead whose location is not confirmed, or a day without
--   holiday data, is held: never scheduled on a guess.
--   Only first emails sent after you switch follow-ups on get them (the earlier ones are never enrolled).

alter table public.owner_settings
  add column followups_enabled boolean not null default false,
  add column followups_start_at timestamptz,
  add column followups_summary_on date;

create table public.followups (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  root_message_id uuid not null references public.messages (id) on delete cascade,
  step smallint not null check (step in (1, 2)),
  counted_from timestamptz not null,          -- when the email this follow-up follows was sent
  due_date date,                              -- local date + 7 days (step 1) / + 1 month (step 2)
  scheduled_date date,                        -- after weekends, holidays and quiet days
  time_zone text,
  window_start timestamptz,
  window_end timestamptz,
  status text not null default 'scheduled'
    check (status in ('scheduled', 'held', 'drafted', 'approved', 'sending', 'sent', 'skipped', 'cancelled')),
  reason text,                                -- why it is held, moved, skipped or cancelled
  message_id uuid references public.messages (id) on delete set null,
  history jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (root_message_id, step),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index followups_calendar on public.followups (owner_id, scheduled_date);
create index followups_business on public.followups (business_id);
alter table public.followups enable row level security;
revoke all on public.followups from anon, authenticated;
grant select on public.followups to authenticated;
create policy read_owned on public.followups for select to authenticated using (owner_id = (select auth.uid()));

create function public.followup_event(event text, detail text default null) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_array(jsonb_build_object('at', now(), 'event', event, 'detail', detail));
$$;

-- Works out (again) when a follow-up is due, in the business's own time zone, skipping weekends, holidays and quiet days.
-- Holds it when the location or the holiday data is missing. Only touches follow-ups not yet drafted.
create function public.plan_followup(target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  f public.followups;
  lead public.businesses;
  local_from date;
  local_today date;
  due date;
  day date;
  off text;
  moved text[] := '{}';
  starts timestamptz;
  new_status text;
  new_reason text;
begin
  select * into f from public.followups where id = target for update;
  if not found or f.status not in ('scheduled', 'held') then return; end if;
  select * into lead from public.businesses where id = f.business_id;
  if lead.location_status is distinct from 'confirmed' or lead.time_zone is null or lead.subdivision_code is null then
    new_reason := 'Held: the location of this business needs your review (' || coalesce(lead.location_note, 'not checked yet') || ')';
    if f.status is distinct from 'held' or f.reason is distinct from new_reason then
      update public.followups set status = 'held', reason = new_reason, time_zone = null, scheduled_date = null, window_start = null,
          window_end = null, updated_at = now(), history = history || public.followup_event('held', new_reason)
        where id = f.id;
    end if;
    return;
  end if;
  local_from := (f.counted_from at time zone lead.time_zone)::date;
  local_today := (now() at time zone lead.time_zone)::date;
  due := case f.step when 1 then local_from + 7 else (local_from + interval '1 month')::date end;
  -- Never in the past: a day that has gone (or today after the sending window) moves to the next day.
  day := greatest(due, local_today);
  if day = local_today and now() >= ((day + time '16:00') at time zone lead.time_zone) then day := day + 1; end if;
  if day > due then moved := moved || format('%s already passed', to_char(due, 'Dy Mon DD')); end if;
  for attempt in 1..60 loop
    off := public.day_off_reason(lead.country, lead.subdivision_code, day);
    exit when off is null;
    if off = 'no holiday data' then
      new_reason := format('Held: no holiday data for %s in %s yet', lead.subdivision_code, extract(year from day));
      if f.status is distinct from 'held' or f.reason is distinct from new_reason then
        update public.followups set status = 'held', reason = new_reason, due_date = due, time_zone = lead.time_zone,
            scheduled_date = null, window_start = null, window_end = null, updated_at = now(),
            history = history || public.followup_event('held', new_reason)
          where id = f.id;
      end if;
      return;
    end if;
    moved := moved || format('%s is %s', to_char(day, 'Dy Mon DD'), off);
    day := day + 1;
  end loop;
  starts := (day + time '10:00') at time zone lead.time_zone;
  new_status := 'scheduled';
  new_reason := case when cardinality(moved) = 0 then null
    else format('Moved from %s to %s: %s', to_char(due, 'Dy Mon DD'), to_char(day, 'Dy Mon DD'), array_to_string(moved, '; ')) end;
  if f.status is distinct from new_status or f.scheduled_date is distinct from day or f.time_zone is distinct from lead.time_zone
     or f.reason is distinct from new_reason then
    update public.followups set status = new_status, reason = new_reason, due_date = due, scheduled_date = day,
        time_zone = lead.time_zone, window_start = starts, window_end = (day + time '16:00') at time zone lead.time_zone,
        updated_at = now(),
        history = history || public.followup_event(case when f.scheduled_date is null then 'scheduled' else 'rescheduled' end,
          format('%s, 10:00–16:00 %s%s', to_char(day, 'Dy Mon DD, YYYY'), lead.time_zone, coalesce('. ' || new_reason, '')))
      where id = f.id;
  end if;
end;
$$;

-- Ends what is still pending for a business (a reply, an unsubscribe, a bounce, Do Not Contact...) and closes its
-- sequence in the contact history, so it is never followed up again.
create function public.cancel_followups(target_business uuid, why text) returns void
language plpgsql security definer set search_path = '' as $$
declare emails text[];
begin
  perform set_config('leadhunter.send', 'on', true);
  -- The calendar first, so its entries read "cancelled: <why>" rather than "skipped" when their drafts are cancelled.
  update public.followups set status = 'cancelled', reason = why, updated_at = now(), history = history || public.followup_event('cancelled', why)
    where business_id = target_business and status in ('scheduled', 'held', 'drafted', 'approved');
  update public.messages set status = 'cancelled', error = left('Follow-up cancelled: ' || why, 500)
    where business_id = target_business and sequence_step > 0 and status in ('draft', 'approved');
  select array_agg(distinct lower(to_email)) into emails from public.messages where business_id = target_business and status = 'sent';
  if emails is not null then
    update public.contact_history set sequence_closed_at = now(), closed_reason = why
      where email = any(emails) and sequence_closed_at is null
        and exists (select 1 from public.followups f where f.business_id = target_business);
  end if;
end;
$$;

-- Emails: a first email sent (after follow-ups were switched on) gets Follow-up 1; Follow-up 1 sent gets Follow-up 2;
-- Follow-up 2 sent closes the sequence. A follow-up draft approved, cancelled or deleted by you updates the calendar.
create function public.followups_on_message() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  settings public.owner_settings;
  created uuid;
begin
  if tg_op = 'DELETE' then
    if old.sequence_step > 0 then
      update public.followups set status = 'skipped', reason = 'Its draft was deleted by you', message_id = null, updated_at = now(),
          history = history || public.followup_event('skipped', 'Draft deleted by you')
        where message_id = old.id and status in ('drafted', 'approved');
    end if;
    return old;
  end if;

  if new.status = 'sent' and old.status is distinct from 'sent' then
    if new.sequence_step = 0 then
      select * into settings from public.owner_settings where owner_id = new.owner_id;
      if coalesce(settings.followups_enabled, false) and settings.followups_start_at is not null
         and coalesce(new.sent_at, now()) >= settings.followups_start_at
         and not exists (select 1 from public.contact_history h where h.owner_id = new.owner_id and h.email = lower(new.to_email)
                           and h.sequence_closed_at is not null) then
        insert into public.followups (owner_id, business_id, root_message_id, step, counted_from, history)
          values (new.owner_id, new.business_id, new.id, 1, coalesce(new.sent_at, now()),
                  public.followup_event('created', 'First email sent'))
          on conflict (root_message_id, step) do nothing returning id into created;
        if created is not null then perform public.plan_followup(created); end if;
      end if;
    else
      update public.followups set status = 'sent', updated_at = now(), history = history || public.followup_event('sent', null)
        where message_id = new.id;
      if new.sequence_step = 1 then
        insert into public.followups (owner_id, business_id, root_message_id, step, counted_from, history)
          values (new.owner_id, new.business_id, new.parent_message_id, 2, coalesce(new.sent_at, now()),
                  public.followup_event('created', 'Follow-up 1 sent'))
          on conflict (root_message_id, step) do nothing returning id into created;
        if created is not null then perform public.plan_followup(created); end if;
      else
        update public.contact_history set sequence_closed_at = now(), closed_reason = 'Follow-up 2 sent: outreach finished'
          where owner_id = new.owner_id and email = lower(new.to_email) and sequence_closed_at is null;
      end if;
    end if;
  elsif new.sequence_step > 0 and new.status is distinct from old.status then
    if new.status = 'approved' then
      update public.followups set status = 'approved', updated_at = now(), history = history || public.followup_event('approved', 'Approved by you')
        where message_id = new.id and status = 'drafted';
    elsif new.status = 'cancelled' then
      update public.followups set status = 'skipped', reason = coalesce(new.error, 'Cancelled by you'), updated_at = now(),
          history = history || public.followup_event('skipped', coalesce(new.error, 'Cancelled by you'))
        where message_id = new.id and status in ('drafted', 'approved');
    end if;
  end if;

  -- A reply ends the sequence.
  if new.replied_at is not null and old.replied_at is null then
    perform public.cancel_followups(new.business_id, 'They replied');
  end if;
  return new;
end;
$$;
create trigger messages_followups after update on public.messages
  for each row execute function public.followups_on_message();
create trigger messages_followups_delete before delete on public.messages
  for each row execute function public.followups_on_message();

-- Unsubscribe, bounce or your own suppression: nothing more to that address.
create function public.followups_on_suppression() returns trigger
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  for target in select distinct business_id from public.messages where owner_id = new.owner_id and lower(to_email) = new.email loop
    perform public.cancel_followups(target, case new.reason when 'bounced' then 'Their address bounced'
      when 'unsubscribed' then 'They unsubscribed' else 'You added their address to the suppression list' end);
  end loop;
  return new;
end;
$$;
create trigger suppressions_followups after insert on public.suppressions
  for each row execute function public.followups_on_suppression();

-- Do Not Contact, Not a fit, or a website found; a location confirmed later reschedules what was held.
create function public.followups_on_business() returns trigger
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  if new.review_status in ('do_not_contact', 'poor_fit') and old.review_status is distinct from new.review_status then
    perform public.cancel_followups(new.id, case new.review_status when 'do_not_contact' then 'Marked Do Not Contact' else 'Marked Not a fit' end);
  elsif new.website_verdict = 'owned' and old.website_verdict is distinct from 'owned' then
    perform public.cancel_followups(new.id, 'A website was found for this business');
  elsif (new.time_zone, new.location_status, new.subdivision_code) is distinct from (old.time_zone, old.location_status, old.subdivision_code) then
    for target in select id from public.followups where business_id = new.id and status in ('scheduled', 'held') loop
      perform public.plan_followup(target);
    end loop;
  end if;
  return new;
end;
$$;
create trigger businesses_followups after update on public.businesses
  for each row execute function public.followups_on_business();

-- The duplicate check: a follow-up is allowed only as Follow-up 1 or 2 of a first email really sent to that same
-- address and business, one per step, Follow-up 2 only after Follow-up 1 was sent, and never once the sequence is
-- closed. Everything else is checked exactly as before (stage 2 version, unchanged below the follow-up part).
create or replace function public.outreach_conflict(target_business uuid, target_email text, ignore_message uuid default null,
                                                    stage text default 'approve') returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  current_owner uuid := (select owner_id from public.businesses where id = target_business);
  email text := lower(trim(target_email));
  domain text := split_part(lower(trim(target_email)), '@', 2);
  statuses text[] := case stage when 'draft' then array['draft', 'approved', 'sending', 'sent']
                                when 'send' then array['sending', 'sent'] else array['approved', 'sending', 'sent'] end;
  hit record;
  lead public.businesses;
  follow public.messages;
  root public.messages;
  free_mail text[] := array['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'hotmail.com',
    'hotmail.co.uk', 'outlook.com', 'live.com', 'live.co.uk', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'protonmail.com',
    'proton.me', 'gmx.com', 'gmx.net', 'mail.com', 'zoho.com', 'btinternet.com', 'sky.com', 'talktalk.net', 'virginmedia.com',
    'ntlworld.com', 'bigpond.com', 'bigpond.net.au', 'optusnet.com.au', 'shaw.ca', 'rogers.com', 'sympatico.ca', 'comcast.net', 'att.net',
    'sbcglobal.net', 'verizon.net', 'cox.net', 'charter.net', 'earthlink.net', 'bellsouth.net', 'yandex.com', 'qq.com'];
  label text := case stage when 'draft' then 'already has an email from you' when 'send' then 'was already emailed'
                           else 'was already emailed (or is queued)' end;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Not allowed'; end if;
  if current_owner is null then return null; end if;

  if ignore_message is not null then
    select * into follow from public.messages where id = ignore_message;
    if found and follow.sequence_step > 0 then
      select * into root from public.messages where id = follow.parent_message_id;
      if root.id is null or root.sequence_step <> 0 or root.status <> 'sent' or root.business_id <> target_business
         or lower(root.to_email) <> email or follow.business_id <> target_business then
        return 'this follow-up does not match its first email';
      end if;
      if exists (select 1 from public.messages m where m.parent_message_id = root.id and m.sequence_step = follow.sequence_step
                   and m.id <> follow.id and m.status not in ('cancelled', 'failed')) then
        return format('Follow-up %s for this business already exists', follow.sequence_step);
      end if;
      if follow.sequence_step = 2 and not exists (select 1 from public.messages m where m.parent_message_id = root.id
                                                    and m.sequence_step = 1 and m.status = 'sent') then
        return 'Follow-up 1 has not been sent';
      end if;
      if exists (select 1 from public.contact_history h where h.owner_id = current_owner and h.email = lower(trim(target_email))
                   and h.sequence_closed_at is not null) then
        return 'the outreach to this address is closed';
      end if;
      return null;
    end if;
  end if;

  select m.to_email, m.status into hit from public.messages m
    where m.owner_id = current_owner and m.id is distinct from ignore_message and lower(m.to_email) = email and m.status = any(statuses)
    order by m.status = 'sent' desc limit 1;
  if found then return format('%s %s (%s)', email, label, hit.status); end if;

  select m.to_email, m.status into hit from public.messages m
    where m.owner_id = current_owner and m.id is distinct from ignore_message and m.business_id = target_business and m.status = any(statuses)
    limit 1;
  if found then return format('this business %s at %s (%s)', label, hit.to_email, hit.status); end if;

  if domain <> '' and not (domain = any(free_mail)) then
    select m.to_email, m.status into hit from public.messages m
      where m.owner_id = current_owner and m.id is distinct from ignore_message and split_part(lower(m.to_email), '@', 2) = domain
        and m.status = any(statuses) limit 1;
    if found then return format('the same company (%s) %s at %s (%s)', domain, label, hit.to_email, hit.status); end if;
  end if;

  select other.name, m.to_email, m.status into hit from public.businesses this
    join public.businesses other on other.owner_id = this.owner_id and other.id <> this.id
      and lower(other.city) = lower(this.city)
      and regexp_replace(lower(other.name), '[^a-z0-9]', '', 'g') = regexp_replace(lower(this.name), '[^a-z0-9]', '', 'g')
    join public.messages m on m.business_id = other.id and m.id is distinct from ignore_message and m.status = any(statuses)
    where this.id = target_business limit 1;
  if found then return format('a business with the same name in the same city (%s) %s at %s (%s)', hit.name, label, hit.to_email, hit.status); end if;

  select * into lead from public.businesses where id = target_business;
  select h.email, h.last_contacted_at into hit from public.contact_history h
    where h.owner_id = current_owner and (h.email = lower(trim(target_email))
      or (lead.identity is not null and h.business_identity = lead.identity)
      or (domain <> '' and not (domain = any(free_mail)) and h.email_domain = domain)
      or (public.contact_key(lead.name) is not null and h.name_key = public.contact_key(lead.name) and h.city_key = public.contact_key(lead.city)))
      and not exists (select 1 from public.messages m where m.id = ignore_message and lower(m.to_email) = h.email and m.status in ('sending', 'sent'))
    order by h.last_contacted_at desc limit 1;
  if found then return format('was already emailed before at %s (%s, contact history)', hit.email, to_char(hit.last_contacted_at, 'Mon DD, YYYY')); end if;

  return null;
end;
$$;
revoke all on function public.outreach_conflict(uuid, text, uuid, text) from public, anon;
grant execute on function public.outreach_conflict(uuid, text, uuid, text) to authenticated;

-- The send step refuses every follow-up for now: in stage 4 they go out automatically in the business's sending window.
-- (Otherwise identical to the current version.)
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
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('send:' || current_owner::text, 0));
  select * into msg from public.messages m where m.id = message_id and m.owner_id = current_owner for update;
  if not found then raise exception 'Message not found'; end if;
  if msg.sequence_step > 0 then raise exception 'Follow-ups are not sent yet: they will go out automatically at their scheduled time'; end if;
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
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending' where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token;
end;
$$;

-- ---------- Your actions on the calendar (signed in) ----------

create function public.require_owner_of_followup(target uuid) returns public.followups
language plpgsql security definer set search_path = '' as $$
declare f public.followups;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  select * into f from public.followups where id = target and owner_id = auth.uid() for update;
  if not found then raise exception 'Follow-up not found'; end if;
  return f;
end;
$$;

-- Confirm a lead's time zone yourself (one of the zones of its state, checked by the app); held follow-ups reschedule.
create function public.confirm_lead_location(target uuid, zone text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform now() at time zone zone;  -- refuses a name that is not a real time zone
  update public.businesses set time_zone = zone, location_status = 'confirmed', location_note = 'Confirmed by you',
      location_checked_at = now()
    where id = target and owner_id = auth.uid() and subdivision_code is not null;
  if not found then raise exception 'Lead not found, or its state/province is unknown'; end if;
end;
$$;

create function public.skip_followup(target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare f public.followups := public.require_owner_of_followup(target);
begin
  if f.status not in ('scheduled', 'held', 'drafted', 'approved') then raise exception 'This follow-up can no longer be skipped'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.followups set status = 'skipped', reason = 'Skipped by you', updated_at = now(),
      history = history || public.followup_event('skipped', 'Skipped by you') where id = f.id;
  if f.message_id is not null then
    update public.messages set status = 'cancelled', error = 'Follow-up skipped by you' where id = f.message_id and status in ('draft', 'approved');
  end if;
  -- Skipping Follow-up 1 ends the sequence (Follow-up 2 is counted from Follow-up 1 being sent).
  if f.step = 1 or f.step = 2 then
    update public.contact_history set sequence_closed_at = now(), closed_reason = format('Follow-up %s skipped by you', f.step)
      where owner_id = f.owner_id and sequence_closed_at is null
        and email = (select lower(to_email) from public.messages where id = f.root_message_id);
  end if;
end;
$$;

create function public.end_followups(target_business uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  if not exists (select 1 from public.businesses where id = target_business and owner_id = auth.uid()) then raise exception 'Lead not found'; end if;
  perform public.cancel_followups(target_business, 'Ended by you');
end;
$$;

-- Move a follow-up to another day of your choice: must be a sending day for that business, today or later.
create function public.move_followup(target uuid, day date) returns void
language plpgsql security definer set search_path = '' as $$
declare
  f public.followups := public.require_owner_of_followup(target);
  lead public.businesses;
  off text;
begin
  if f.status not in ('scheduled', 'drafted', 'approved') then raise exception 'Only a scheduled follow-up can be moved'; end if;
  select * into lead from public.businesses where id = f.business_id;
  if lead.time_zone is null then raise exception 'Confirm the location of this business first'; end if;
  if day < (now() at time zone lead.time_zone)::date then raise exception 'Pick today or a later day'; end if;
  off := public.day_off_reason(lead.country, lead.subdivision_code, day);
  if off is not null then raise exception 'Not a sending day for this business (%)', off; end if;
  update public.followups set scheduled_date = day, window_start = (day + time '10:00') at time zone lead.time_zone,
      window_end = (day + time '16:00') at time zone lead.time_zone, reason = format('Moved by you to %s', to_char(day, 'Dy Mon DD')),
      updated_at = now(), history = history || public.followup_event('rescheduled', format('Moved by you to %s', to_char(day, 'Dy Mon DD, YYYY')))
    where id = f.id;
end;
$$;

-- Switch follow-ups on or off. Switching on starts counting from now: only first emails sent from now on get follow-ups.
create function public.set_followups_enabled(enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  insert into public.owner_settings (owner_id, followups_enabled, followups_start_at)
    values (auth.uid(), enabled, case when enabled then now() end)
    on conflict (owner_id) do update set followups_enabled = enabled,
      followups_start_at = case when enabled and not public.owner_settings.followups_enabled then now() else public.owner_settings.followups_start_at end;
end;
$$;

-- ---------- The scheduled job (scheduler key) ----------

-- Plans again what is scheduled or held (a location confirmed, holiday data loaded, a day passed), then returns the
-- follow-ups to prepare as drafts: due within the next 3 days and not drafted yet (at most 10 per run).
create function public.scheduler_followups_to_prepare(scheduler_key text)
returns table (followup_id uuid, step smallint, business_name text, to_email text, root_subject text, scheduled_date date,
               sender_name text, sender_business text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  target uuid;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and followups_enabled) then return; end if;
  for target in select id from public.followups where owner_id = owner and status in ('scheduled', 'held') loop
    perform public.plan_followup(target);
  end loop;
  return query
    select f.id, f.step, b.name, r.to_email, r.subject, f.scheduled_date, os.sender_name, os.business_name
    from public.followups f
    join public.businesses b on b.id = f.business_id
    join public.messages r on r.id = f.root_message_id
    join public.owner_settings os on os.owner_id = f.owner_id
    where f.owner_id = owner and f.status = 'scheduled' and f.message_id is null
      and f.scheduled_date <= (now() at time zone f.time_zone)::date + 3
    order by f.scheduled_date limit 10;
end;
$$;

-- Saves a prepared follow-up as a draft for you to approve (never sent from here).
create function public.scheduler_save_followup_draft(scheduler_key text, target uuid, draft_subject text, draft_body text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  f public.followups;
  root public.messages;
  created uuid;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  select * into f from public.followups where id = target and owner_id = owner for update;
  if not found or f.status <> 'scheduled' or f.message_id is not null then return false; end if;
  select * into root from public.messages where id = f.root_message_id;
  insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by, sequence_step, parent_message_id)
    values (owner, f.business_id, root.to_email, left(draft_subject, 200), left(draft_body, 8000), 'template', f.step, root.id)
    returning id into created;
  update public.followups set status = 'drafted', message_id = created, updated_at = now(),
      history = history || public.followup_event('drafted', 'Draft ready for your approval')
    where id = f.id;
  return true;
end;
$$;

-- Once a day (from 8 AM US Eastern): what needs you, for the Telegram summary. Null when already sent today.
create function public.scheduler_followups_summary(scheduler_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  today date := (now() at time zone 'America/New_York')::date;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if extract(hour from now() at time zone 'America/New_York') < 8 then return null; end if;
  update public.owner_settings set followups_summary_on = today
    where owner_id = owner and followups_enabled and followups_summary_on is distinct from today;
  if not found then return null; end if;
  return jsonb_build_object(
    'waiting_approval', (select count(*) from public.followups where owner_id = owner and status = 'drafted'),
    'approved', (select count(*) from public.followups where owner_id = owner and status = 'approved'),
    'held', (select count(*) from public.followups where owner_id = owner and status = 'held'),
    'due_today', (select count(*) from public.followups where owner_id = owner and status in ('scheduled', 'drafted', 'approved')
                    and scheduled_date = (now() at time zone time_zone)::date),
    'needs_location', (select count(*) from public.businesses where owner_id = owner and location_status = 'needs_review'
                         and exists (select 1 from public.messages m where m.business_id = businesses.id and m.status = 'sent')));
end;
$$;

do $$
declare fn text;
begin
  foreach fn in array array['followup_event(text, text)', 'plan_followup(uuid)', 'cancel_followups(uuid, text)', 'followups_on_message()',
                            'followups_on_suppression()', 'followups_on_business()', 'require_owner_of_followup(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
  end loop;
  foreach fn in array array['confirm_lead_location(uuid, text)', 'skip_followup(uuid)', 'end_followups(uuid)', 'move_followup(uuid, date)',
                            'set_followups_enabled(boolean)'] loop
    execute format('revoke all on function public.%s from public, anon', fn);
    execute format('grant execute on function public.%s to authenticated', fn);
  end loop;
  foreach fn in array array['scheduler_followups_to_prepare(text)', 'scheduler_save_followup_draft(text, uuid, text, text)',
                            'scheduler_followups_summary(text)'] loop
    execute format('revoke all on function public.%s from public', fn);
    execute format('grant execute on function public.%s to anon, authenticated', fn);
  end loop;
end;
$$;
