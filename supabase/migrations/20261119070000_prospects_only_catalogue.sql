-- Nationwide coverage on the free database tier: the catalogue keeps only businesses that could need a
-- website. The importer matches Overture Maps Places itself, adds Overture businesses that OpenStreetMap
-- lacks, and drops businesses with a website of their own, permanently closed businesses and chains.
-- Check results and Overture evidence now live on each place, so the search no longer needs a full
-- materialized copy of the catalogue. place_checks keeps website-check results (and remembers businesses
-- found to have a website, so they are not re-imported).

drop view public.active_places, public.place_locations, public.place_categories, public.prospect_counts;
drop materialized view public.place_status_counts, public.place_categories_mv, public.place_locations_mv, public.place_search;

-- Rows of datasets that are not active are never searchable; remove any left behind.
delete from public.places p using public.datasets d where d.id = p.dataset_id and d.status <> 'active';

alter table public.datasets add column source_records integer;
update public.datasets set source_records = record_count where source_records is null;

alter table public.places
  add column overture_id text,
  add column overture_name text,
  add column overture_match text,
  add column overture_websites text[],
  add column overture_socials text[],
  add column overture_phones text[],
  add column overture_emails text[],
  add column overture_sources text[],
  add column overture_status text,
  add column overture_checked_at timestamptz,
  add column web_status text,
  add column web_url text,
  add column web_reason text,
  add column web_checked_at timestamptz;

update public.places p set overture_id = c.overture_id, overture_name = c.overture_name, overture_match = c.overture_match,
    overture_websites = c.overture_websites, overture_socials = c.overture_socials, overture_phones = c.overture_phones,
    overture_emails = c.overture_emails, overture_sources = c.overture_sources, overture_status = c.overture_status,
    overture_checked_at = c.overture_checked_at, web_status = c.web_status, web_url = c.web_url, web_reason = c.web_reason,
    web_checked_at = c.web_checked_at
  from public.place_checks c where c.identity = p.identity;

alter table public.places
  add column has_email boolean generated always as (email is not null or coalesce(cardinality(overture_emails), 0) > 0) stored,
  add column contact_rank smallint generated always as (case
      when email is not null or coalesce(cardinality(overture_emails), 0) > 0 then 0
      when phone is not null or coalesce(cardinality(overture_phones), 0) > 0 then 1
      when website_status = 'third_party_only' or coalesce(cardinality(overture_socials), 0) > 0 then 2
      else 3 end) stored,
  add column prospect_status text generated always as (case
      when overture_status = 'permanently_closed' then 'closed'
      when web_status in ('owned', 'exists') then 'has_website'
      when web_status = 'broken' then 'broken_website'
      when web_status = 'ambiguous' then 'needs_review'
      when web_status = 'no_site_found' and (website_status = 'third_party_only' or coalesce(cardinality(overture_socials), 0) > 0) then 'social_only'
      when web_status = 'no_site_found' then 'likely_prospect'
      when coalesce(cardinality(overture_websites), 0) > 0 or website_status = 'website_candidate' then 'listed_website'
      else 'unchecked' end) stored,
  add column prospect_rank smallint generated always as (case
      when overture_status = 'permanently_closed' then 7
      when web_status in ('owned', 'exists') then 6
      when web_status = 'broken' then 2
      when web_status = 'ambiguous' then 3
      when web_status = 'no_site_found' and (website_status = 'third_party_only' or coalesce(cardinality(overture_socials), 0) > 0) then 1
      when web_status = 'no_site_found' then 0
      when coalesce(cardinality(overture_websites), 0) > 0 or website_status = 'website_candidate' then 5
      else 4 end) stored;

-- Apply the new rule to what is already stored: listed websites and closed businesses go.
delete from public.places where prospect_status in ('listed_website', 'closed');
update public.datasets d set record_count = (select count(*) from public.places p where p.dataset_id = d.id) where d.status = 'active';

alter table public.place_checks
  drop column overture_release, drop column overture_checked_at, drop column overture_id, drop column overture_name,
  drop column overture_match, drop column overture_distance_m, drop column overture_similarity, drop column overture_websites,
  drop column overture_socials, drop column overture_phones, drop column overture_sources, drop column overture_status,
  drop column overture_emails;

drop index public.places_filter;
create index places_location on public.places (country, subdivision_code, city_id, category);
create index places_order on public.places (contact_rank, prospect_rank, name, id);
create index places_status on public.places (prospect_status, contact_rank);
create index places_email on public.places (country, subdivision_code) where has_email;
create index places_due on public.places (web_checked_at asc nulls first, contact_rank);

-- Imports load and activate in one transaction, and activation deletes the previous rows, so every
-- committed row belongs to an active dataset.
create view public.place_search as select * from public.places;
create materialized view public.place_locations_mv as
  select country, subdivision_code, subdivision_name, city_id, city_name, county_name, count(*)::integer as places
  from public.places group by country, subdivision_code, subdivision_name, city_id, city_name, county_name;
create materialized view public.place_categories_mv as
  select country, category, count(*)::integer as places from public.places group by country, category;
create materialized view public.place_status_counts as
  select country, subdivision_code, prospect_status, count(*)::integer as places, count(*) filter (where has_email)::integer as with_email
  from public.places group by country, subdivision_code, prospect_status;
revoke all on public.place_search, public.place_locations_mv, public.place_categories_mv, public.place_status_counts from public, anon, authenticated;

create view public.active_places as select * from public.places where (select public.is_admin());
create view public.place_locations as select * from public.place_locations_mv where (select public.is_admin());
create view public.place_categories as select * from public.place_categories_mv where (select public.is_admin());
create view public.prospect_counts as select * from public.place_status_counts where (select public.is_admin());
revoke all on public.active_places, public.place_locations, public.place_categories, public.prospect_counts from public, anon;
grant select on public.active_places, public.place_locations, public.place_categories, public.prospect_counts to authenticated;

create or replace function public.refresh_place_search() returns void
language plpgsql security definer set search_path = '' as $$
begin
  refresh materialized view public.place_locations_mv;
  refresh materialized view public.place_categories_mv;
  refresh materialized view public.place_status_counts;
end;
$$;
revoke all on function public.refresh_place_search() from public, anon, authenticated;

-- Forget check results for businesses no longer stored, except the memory that a business has a website.
create function public.prune_place_checks() returns void
language sql set search_path = '' as $$
  delete from public.place_checks c
  where not exists (select 1 from public.places p where p.identity = c.identity)
    and (c.web_status is null or c.web_status not in ('owned', 'exists') or c.web_checked_at < now() - interval '180 days');
  update public.place_checks c set web_signals = null, web_reason = null, web_url = null
  where web_signals is not null and not exists (select 1 from public.places p where p.identity = c.identity);
$$;
revoke all on function public.prune_place_checks() from public, anon, authenticated;
select public.prune_place_checks();

-- Activation applies remembered check results, drops businesses recently found to have a website, and
-- refuses a load whose source was sharply smaller than the previous one (a truncated download).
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
      and c.web_checked_at > now() - interval '180 days';
  update public.places p set web_status = c.web_status, web_url = c.web_url, web_reason = c.web_reason, web_checked_at = c.web_checked_at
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
