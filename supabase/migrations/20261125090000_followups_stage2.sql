-- Follow-ups, stage 2: the data follow-ups will need. Nothing is sent and nothing existing is changed or removed:
--   1. each lead's state/province code and confirmed time zone (filled in by the nightly GitHub job);
--   2. new fields on emails for the two follow-ups (unused until stage 3);
--   3. a permanent contact history: every address, company and business ever emailed, kept for good;
--   4. public holidays (and your quiet days) by country and state/province.

-- 1. Where each lead is, for its local time and its local holidays. "needs_review" means the location could not be
-- confirmed: its follow-ups are held (never sent at a guessed time) until it is confirmed.
alter table public.businesses
  add column subdivision_code text check (subdivision_code ~ '^(US|GB|CA|AU)-[A-Z]{2,3}$'),
  add column time_zone text,
  add column location_status text check (location_status in ('confirmed', 'needs_review')),
  add column location_note text,
  add column location_checked_at timestamptz;

-- 2. Follow-ups are ordinary emails linked to the first one: step 0 is the first email, 1 and 2 the follow-ups.
-- Only the send workflow can set these (the app's direct-update permission on emails stays limited to the draft text).
alter table public.messages
  add column sequence_step smallint not null default 0 check (sequence_step between 0 and 2),
  add column parent_message_id uuid references public.messages (id) on delete cascade,
  add column send_after timestamptz,
  add column app_label text;
alter table public.messages add constraint messages_followup_has_parent
  check ((sequence_step = 0 and parent_message_id is null) or (sequence_step > 0 and parent_message_id is not null));
-- At most one live follow-up per step of a conversation.
create unique index messages_one_followup_per_step on public.messages (parent_message_id, sequence_step)
  where sequence_step > 0 and status not in ('cancelled', 'failed');

-- 3. Permanent contact history. Written automatically whenever an email is sent; not linked to leads, so deleting a
-- lead (or research removing one) never removes it; it cannot be edited back, deleted or emptied.
create table public.contact_history (
  owner_id uuid not null,
  email text not null check (email = lower(email) and email like '%@%'),
  email_domain text not null,
  business_identity text,
  business_name text,
  name_key text,
  city_key text,
  country text,
  first_contacted_at timestamptz not null,
  last_contacted_at timestamptz not null,
  emails_sent integer not null default 1 check (emails_sent >= 1),
  sequence_closed_at timestamptz,
  closed_reason text,
  recorded_from text not null check (recorded_from in ('backfill', 'send')),
  primary key (owner_id, email)
);
create index contact_history_domain on public.contact_history (owner_id, email_domain);
create index contact_history_identity on public.contact_history (owner_id, business_identity);
create index contact_history_name_city on public.contact_history (owner_id, name_key, city_key);
alter table public.contact_history enable row level security;
revoke all on public.contact_history from anon, authenticated;
grant select on public.contact_history to authenticated;
create policy read_owned on public.contact_history for select to authenticated using (owner_id = (select auth.uid()));

create function public.protect_contact_history() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or tg_op = 'TRUNCATE' then
    raise exception 'The contact history is permanent and cannot be deleted';
  end if;
  if (new.owner_id, new.email, new.first_contacted_at, new.recorded_from) is distinct from
     (old.owner_id, old.email, old.first_contacted_at, old.recorded_from) then
    raise exception 'Contact history entries cannot be rewritten';
  end if;
  if new.emails_sent < old.emails_sent or new.last_contacted_at < old.last_contacted_at then
    raise exception 'Contact history only moves forward';
  end if;
  if old.sequence_closed_at is not null and new.sequence_closed_at is distinct from old.sequence_closed_at then
    raise exception 'A closed outreach sequence stays closed';
  end if;
  return new;
end;
$$;
create trigger contact_history_protect_rows before update or delete on public.contact_history
  for each row execute function public.protect_contact_history();
create trigger contact_history_protect_table before truncate on public.contact_history
  for each statement execute function public.protect_contact_history();

-- Name and city in a comparable form (the same shop saved twice from two listings).
create function public.contact_key(value text) returns text
language sql immutable set search_path = '' as $$ select nullif(regexp_replace(lower(coalesce(value, '')), '[^a-z0-9]', '', 'g'), '') $$;

-- Every email that goes out is recorded (one row per address, counting the emails it received).
create function public.record_contact() returns trigger
language plpgsql security definer set search_path = '' as $$
declare lead public.businesses;
begin
  select * into lead from public.businesses where id = new.business_id;
  insert into public.contact_history (owner_id, email, email_domain, business_identity, business_name, name_key, city_key, country,
                                      first_contacted_at, last_contacted_at, emails_sent, recorded_from)
    values (new.owner_id, lower(new.to_email), split_part(lower(new.to_email), '@', 2), lead.identity, lead.name,
            public.contact_key(lead.name), public.contact_key(lead.city), lead.country,
            coalesce(new.sent_at, now()), coalesce(new.sent_at, now()), 1, 'send')
    on conflict (owner_id, email) do update set
      last_contacted_at = greatest(public.contact_history.last_contacted_at, excluded.last_contacted_at),
      emails_sent = public.contact_history.emails_sent + 1,
      business_identity = coalesce(public.contact_history.business_identity, excluded.business_identity),
      business_name = coalesce(public.contact_history.business_name, excluded.business_name),
      name_key = coalesce(public.contact_history.name_key, excluded.name_key),
      city_key = coalesce(public.contact_history.city_key, excluded.city_key),
      country = coalesce(public.contact_history.country, excluded.country);
  return new;
end;
$$;
create trigger messages_record_contact after update of status on public.messages
  for each row when (new.status = 'sent' and old.status is distinct from 'sent')
  execute function public.record_contact();

-- Record everyone already emailed (record only: nothing about them changes and no follow-up is created).
insert into public.contact_history (owner_id, email, email_domain, business_identity, business_name, name_key, city_key, country,
                                    first_contacted_at, last_contacted_at, emails_sent, recorded_from)
select distinct on (m.owner_id, lower(m.to_email))
  m.owner_id, lower(m.to_email), split_part(lower(m.to_email), '@', 2), b.identity, b.name,
  public.contact_key(b.name), public.contact_key(b.city), b.country,
  min(coalesce(m.sent_at, m.created_at)) over (partition by m.owner_id, lower(m.to_email)),
  max(coalesce(m.sent_at, m.created_at)) over (partition by m.owner_id, lower(m.to_email)),
  count(*) over (partition by m.owner_id, lower(m.to_email)),
  'backfill'
from public.messages m left join public.businesses b on b.id = m.business_id
where m.status in ('sending', 'sent')
order by m.owner_id, lower(m.to_email), coalesce(m.sent_at, m.created_at) desc
on conflict (owner_id, email) do nothing;

-- The duplicate check also consults the contact history, so a business emailed before is still recognised after its
-- lead was removed or when it turns up again in a later search or import. (Its earlier checks are unchanged.)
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

  -- The permanent contact history: emailed before, even if that lead no longer exists.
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

-- 4. Public holidays by country and state/province ('' = the whole country), loaded by the GitHub job from the
-- `holidays` library and cross-checked against Nager.Date and the UK government's official list. Quiet days (Christmas
-- Eve, New Year's Eve, and in the US Dec 26 and the day after Thanksgiving) are kind 'quiet'. Coverage records which
-- years and places are loaded: a follow-up for a place with no coverage is held, never sent on a possible holiday.
create table public.public_holidays (
  country text not null check (country in ('US', 'GB', 'CA', 'AU')),
  subdivision text not null default '',
  holiday_date date not null,
  name text not null,
  kind text not null check (kind in ('public', 'quiet')),
  sources text[] not null,
  disputed boolean not null default false,
  loaded_at timestamptz not null default now(),
  primary key (country, subdivision, holiday_date, name)
);
create index public_holidays_lookup on public.public_holidays (country, holiday_date);
create table public.holiday_coverage (
  country text not null,
  subdivision text not null,
  year integer not null,
  sources text[] not null,
  loaded_at timestamptz not null default now(),
  primary key (country, subdivision, year)
);
do $$
declare table_name text;
begin
  foreach table_name in array array['public_holidays', 'holiday_coverage'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format('grant select on public.%I to authenticated', table_name);
    execute format('create policy read_all on public.%I for select to authenticated using (true)', table_name);
  end loop;
end;
$$;

-- Why a day is not a sending day for a business in this place, or null when it is one. 'no holiday data' when the
-- place's holidays for that year are not loaded (follow-ups then wait rather than guess).
create function public.day_off_reason(country text, subdivision text, day date) returns text
language sql stable set search_path = '' as $$
  select case
    when extract(isodow from day) in (6, 7) then 'weekend'
    when not exists (select 1 from public.holiday_coverage c where c.country = day_off_reason.country
                       and c.subdivision = coalesce(day_off_reason.subdivision, '') and c.year = extract(year from day)::integer)
      then 'no holiday data'
    else (select string_agg(distinct h.name, '; ' order by h.name) from public.public_holidays h
          where h.country = day_off_reason.country and h.subdivision in ('', coalesce(day_off_reason.subdivision, ''))
            and h.holiday_date = day)
  end;
$$;
revoke all on function public.day_off_reason(text, text, date) from public, anon;
grant execute on function public.day_off_reason(text, text, date) to authenticated;
