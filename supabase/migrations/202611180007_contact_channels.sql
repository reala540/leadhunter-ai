-- Contact channels beyond email: most prospects publish a phone number or a social profile, not an email.

-- Overture also lists email addresses for some businesses.
alter table public.place_checks add column overture_emails text[];

create or replace view public.active_places with (security_invoker = true) as
  select p.*,
    c.overture_name, c.overture_match, c.overture_websites, c.overture_socials, c.overture_sources, c.overture_status,
    c.overture_checked_at, c.web_status, c.web_url, c.web_reason, c.web_checked_at,
    case
      when c.overture_status = 'permanently_closed' then 'closed'
      when c.web_status in ('owned', 'exists') then 'has_website'
      when c.web_status = 'broken' then 'broken_website'
      when c.web_status = 'ambiguous' then 'needs_review'
      when c.web_status = 'no_site_found' and (p.website_status = 'third_party_only' or coalesce(cardinality(c.overture_socials), 0) > 0) then 'social_only'
      when c.web_status = 'no_site_found' then 'likely_prospect'
      when coalesce(cardinality(c.overture_websites), 0) > 0 or p.website_status = 'website_candidate' then 'listed_website'
      else 'unchecked'
    end as prospect_status,
    c.overture_phones, c.overture_emails
  from public.places p
  join public.datasets d on d.id = p.dataset_id and d.status = 'active'
  left join public.place_checks c on c.identity = p.identity;

-- Lead contacts may now be social profiles, and may come from Overture.
alter table public.business_contacts drop constraint business_contacts_kind_check;
alter table public.business_contacts add constraint business_contacts_kind_check check (kind in ('email', 'phone', 'social'));
alter table public.business_contacts drop constraint business_contacts_source_check;
alter table public.business_contacts add constraint business_contacts_source_check check (source in ('listing', 'website', 'manual', 'overture'));
alter table public.business_contacts drop constraint business_contacts_value_check;
alter table public.business_contacts add constraint business_contacts_value_check check (length(value) between 3 and 2048);

-- The overnight bulk check is recorded on saved leads as its own method.
alter table public.verification_checks drop constraint verification_checks_method_check;
alter table public.verification_checks add constraint verification_checks_method_check
  check (method in ('source_link', 'domain_guess', 'web_search', 'site_page', 'manual', 'bulk_check'));

-- Every call, voicemail or message you send by hand, and how it went.
create table public.contact_attempts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  channel text not null check (channel in ('phone', 'social', 'email', 'in_person', 'other')),
  outcome text not null check (outcome in ('no_answer', 'voicemail', 'sent', 'interested', 'not_interested', 'do_not_contact', 'call_back', 'wrong_number')),
  note text not null default '' check (length(note) <= 1000),
  created_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index contact_attempts_recent on public.contact_attempts (owner_id, business_id, created_at desc);
alter table public.contact_attempts enable row level security;
revoke all on public.contact_attempts from anon, authenticated;
grant select, insert on public.contact_attempts to authenticated;
create policy read_owned on public.contact_attempts for select to authenticated using (owner_id = (select auth.uid()));
create policy insert_owned on public.contact_attempts for insert to authenticated
  with check (owner_id = (select auth.uid()) and (select public.is_admin()));

-- Log each attempt in the lead's history and move the pipeline stage forward (never backwards).
create function public.apply_contact_attempt() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (new.owner_id, new.business_id, 'outreach', jsonb_build_object('channel', new.channel, 'outcome', new.outcome));
  if new.outcome = 'do_not_contact' then
    update public.businesses set review_status = 'do_not_contact', stage = 'lost' where owner_id = new.owner_id and id = new.business_id;
  elsif new.outcome in ('not_interested', 'wrong_number') then
    update public.businesses set stage = 'lost' where owner_id = new.owner_id and id = new.business_id and stage not in ('won');
  elsif new.outcome = 'interested' then
    update public.businesses set stage = 'interested' where owner_id = new.owner_id and id = new.business_id
      and stage in ('prospect', 'contacted', 'replied');
  else
    update public.businesses set stage = 'contacted' where owner_id = new.owner_id and id = new.business_id and stage = 'prospect';
  end if;
  return new;
end;
$$;
revoke all on function public.apply_contact_attempt() from public, anon, authenticated;
create trigger contact_attempts_apply after insert on public.contact_attempts
  for each row execute function public.apply_contact_attempt();
