-- Prospect evidence for stored businesses. Checks are keyed by business identity, so they survive
-- weekly dataset refreshes and are only re-run when stale. Written by the GitHub Actions enrichment job
-- (database owner); the administrator can only read them.

create table public.place_checks (
  identity text primary key check (identity ~ '^[a-f0-9]{64}$'),
  overture_release text,
  overture_checked_at timestamptz,
  overture_id text,
  overture_name text,
  overture_match text check (overture_match in ('phone', 'name')),
  overture_distance_m real,
  overture_similarity real,
  overture_websites text[],
  overture_socials text[],
  overture_phones text[],
  overture_sources text[],
  overture_status text,
  web_status text check (web_status in ('owned', 'broken', 'ambiguous', 'no_site_found')),
  web_url text,
  web_reason text,
  web_signals jsonb,
  web_checked_at timestamptz
);
create index place_checks_web_due on public.place_checks (web_checked_at nulls first);

create table public.enrichment_runs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('overture', 'webcheck')),
  region text not null,
  release text,
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  processed integer not null default 0,
  summary jsonb not null default '{}',
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create table public.accuracy_reviews (
  owner_id uuid not null references public.profiles on delete cascade,
  identity text not null,
  place_name text not null,
  app_status text not null,
  answer text not null check (answer in ('has_website', 'social_only', 'no_website', 'closed', 'unsure')),
  note text not null default '' check (length(note) <= 500),
  reviewed_at timestamptz not null default now(),
  primary key (owner_id, identity)
);

alter table public.place_checks enable row level security;
alter table public.enrichment_runs enable row level security;
alter table public.accuracy_reviews enable row level security;
revoke all on public.place_checks, public.enrichment_runs, public.accuracy_reviews from anon, authenticated;
grant select on public.place_checks, public.enrichment_runs to authenticated;
create policy read_checks on public.place_checks for select to authenticated using ((select public.is_admin()));
create policy read_runs on public.enrichment_runs for select to authenticated using ((select public.is_admin()));
grant select, insert, update, delete on public.accuracy_reviews to authenticated;
create policy own_reviews on public.accuracy_reviews for all to authenticated
  using (owner_id = (select auth.uid()) and (select public.is_admin()))
  with check (owner_id = (select auth.uid()) and (select public.is_admin()));

-- Searchable places with their prospect status. "No website listed" in a source is never treated as
-- a prospect on its own: a business becomes a prospect only after the website check found nothing.
create or replace view public.active_places with (security_invoker = true) as
  select p.*,
    c.overture_name, c.overture_match, c.overture_websites, c.overture_socials, c.overture_sources, c.overture_status,
    c.overture_checked_at, c.web_status, c.web_url, c.web_reason, c.web_checked_at,
    case
      when c.overture_status = 'permanently_closed' then 'closed'
      when c.web_status = 'owned' then 'has_website'
      when c.web_status = 'broken' then 'broken_website'
      when c.web_status = 'ambiguous' then 'needs_review'
      when c.web_status = 'no_site_found' and (p.website_status = 'third_party_only' or coalesce(cardinality(c.overture_socials), 0) > 0) then 'social_only'
      when c.web_status = 'no_site_found' then 'likely_prospect'
      when coalesce(cardinality(c.overture_websites), 0) > 0 or p.website_status = 'website_candidate' then 'listed_website'
      else 'unchecked'
    end as prospect_status
  from public.places p
  join public.datasets d on d.id = p.dataset_id and d.status = 'active'
  left join public.place_checks c on c.identity = p.identity;
create index places_identity_dataset on public.places (identity, dataset_id);
