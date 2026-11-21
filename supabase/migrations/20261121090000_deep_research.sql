-- Deep research: AI models search Google for a business's own website (scripts/deep_research.py, run nightly and on
-- request). A confirmed website turns the business into "has a website", so it leaves the prospect lists and can no
-- longer be selected or emailed with the new-website offer.

alter table public.places
  add column research_status text check (research_status in ('website', 'none', 'unsure')),
  add column research_url text,
  add column research_note text check (length(research_note) <= 1000),
  add column research_at timestamptz,
  add column research_requested_at timestamptz;
-- Remembered across re-imports, like website checks.
alter table public.place_checks
  add column research_status text check (research_status in ('website', 'none', 'unsure')),
  add column research_url text,
  add column research_note text check (length(research_note) <= 1000),
  add column research_at timestamptz;
alter table public.businesses add column research_requested_at timestamptz, add column research_at timestamptz;

alter table public.verification_checks drop constraint verification_checks_method_check;
alter table public.verification_checks add constraint verification_checks_method_check
  check (method in ('source_link', 'domain_guess', 'web_search', 'site_page', 'manual', 'bulk_check', 'deep_research'));

do $$
declare name text;
begin
  select conname into name from pg_constraint where conrelid = 'public.enrichment_runs'::regclass and contype = 'c'
    and pg_get_constraintdef(oid) like '%overture%webcheck%';
  if name is not null then execute format('alter table public.enrichment_runs drop constraint %I', name); end if;
end $$;
alter table public.enrichment_runs add constraint enrichment_runs_kind_check check (kind in ('overture', 'webcheck', 'research'));

-- The views list the table's columns at creation time; recreate them so they include the new ones.
drop view public.active_places;
drop view public.place_search;
create view public.place_search as select * from public.places;
revoke all on public.place_search from public, anon, authenticated;
create view public.active_places as select * from public.places where (select public.is_admin());
revoke all on public.active_places from public, anon;
grant select on public.active_places to authenticated;

-- Next businesses to research automatically: an email address and no website found, never researched.
create index places_research_due on public.places (prospect_rank, contact_rank)
  where research_at is null and has_email and prospect_status in ('likely_prospect', 'social_only');
create index places_research_requested on public.places (research_requested_at) where research_requested_at is not null;
create index businesses_research_requested on public.businesses (research_requested_at) where research_requested_at is not null;

-- Queue businesses (from Find businesses) and saved leads for deep research. Returns how many were queued.
create function public.request_research(place_ids uuid[], business_ids uuid[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  queued integer := 0;
  added integer;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  update public.places set research_requested_at = now() where id = any(coalesce(place_ids, '{}')) and prospect_status <> 'has_website';
  get diagnostics added = row_count;
  queued := queued + added;
  update public.businesses set research_requested_at = now() where id = any(coalesce(business_ids, '{}')) and owner_id = auth.uid();
  get diagnostics added = row_count;
  return queued + added;
end;
$$;
revoke all on function public.request_research(uuid[], uuid[]) from public, anon;
grant execute on function public.request_research(uuid[], uuid[]) to authenticated;

-- Activation also carries over research results.
create or replace function public.activate_dataset(target uuid, min_ratio numeric default 0.5) returns integer
language plpgsql set search_path = '' as $$
declare
  loaded public.datasets;
  previous public.datasets;
  total integer;
begin
  select * into loaded from public.datasets where id = target for update;
  if not found or loaded.status <> 'loading' then raise exception 'Dataset is not loading'; end if;
  delete from public.places p using public.place_checks c
    where p.dataset_id = target and c.identity = p.identity and c.web_status in ('owned', 'exists')
      and c.web_checked_at > now() - interval '180 days'
      and not (c.web_status = 'owned' and coalesce(cardinality(c.web_improvements), 0) > 0
               and coalesce(c.web_url ~* '^https?://[^/]+\.(square\.site|wordpress\.com|weebly\.com|wixsite\.com|jimdosite\.com|webflow\.io)(/|$)', false));
  update public.places p set web_status = c.web_status, web_url = c.web_url, web_reason = c.web_reason, web_checked_at = c.web_checked_at,
      web_attempts = c.web_attempts, web_improvements = c.web_improvements,
      research_status = c.research_status, research_url = c.research_url, research_note = c.research_note, research_at = c.research_at
    from public.place_checks c where p.dataset_id = target and c.identity = p.identity;
  select count(*) into total from public.places where dataset_id = target;
  if total = 0 then raise exception 'Refusing to activate an empty dataset'; end if;
  select * into previous from public.datasets where source = loaded.source and region = loaded.region and status = 'active' for update;
  if found and coalesce(loaded.source_records, total) < coalesce(previous.source_records, previous.record_count) * min_ratio then
    raise exception 'Refusing to activate: % source records is less than % of the previous % records',
      coalesce(loaded.source_records, total), min_ratio, coalesce(previous.source_records, previous.record_count);
  end if;
  if found then
    update public.datasets set status = 'superseded' where id = previous.id;
    delete from public.places where dataset_id = previous.id;
  end if;
  update public.datasets set status = 'active', record_count = total, finished_at = now(), error = null where id = target;
  perform public.prune_place_checks();
  perform public.refresh_place_search();
  return total;
end;
$$;

-- Checks that timed out in one run before the timeout fix went live are still "needs review"; retry them instead.
update public.place_checks set web_status = 'incomplete', web_attempts = 1, web_signals = null
  where web_status = 'ambiguous' and web_reason ilike '%timed out%';
update public.places set web_status = 'incomplete', web_attempts = 1
  where web_status = 'ambiguous' and web_reason ilike '%timed out%';

select public.refresh_place_search();
