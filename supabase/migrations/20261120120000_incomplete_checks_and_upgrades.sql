-- 1. A website check that runs out of time is "incomplete" (retried automatically, up to 3 times), not
--    "needs review": only genuinely unclear matches need a person.
-- 2. Businesses with a confirmed site on a free website builder (Square Online, Wix, WordPress.com, Weebly, Jimdo,
--    Webflow) and at least one specific, checkable improvement form a separate "Website upgrade" list.

alter table public.place_checks drop constraint place_checks_web_status_check;
alter table public.place_checks add constraint place_checks_web_status_check
  check (web_status in ('owned', 'exists', 'broken', 'ambiguous', 'no_site_found', 'incomplete'));
alter table public.place_checks add column web_attempts smallint not null default 0, add column web_improvements text[];

drop view public.prospect_counts;
drop materialized view public.place_status_counts;
drop view public.active_places;
drop view public.place_search;
alter table public.places drop column prospect_rank, drop column prospect_status;
alter table public.places add column web_attempts smallint not null default 0, add column web_improvements text[];

-- Past timeouts become incomplete checks, due for a retry.
update public.place_checks set web_status = 'incomplete', web_attempts = 1, web_signals = null
  where web_status = 'ambiguous' and web_reason ilike '%timed out%';
update public.places set web_status = 'incomplete', web_attempts = 1
  where web_status = 'ambiguous' and web_reason ilike '%timed out%';

alter table public.places
  add column prospect_status text generated always as (case
      when overture_status = 'permanently_closed' then 'closed'
      when web_status = 'incomplete' then 'check_incomplete'
      when web_status = 'owned' and web_url ~* '^https?://[^/]+\.(square\.site|wordpress\.com|weebly\.com|wixsite\.com|jimdosite\.com|webflow\.io)(/|$)'
        and coalesce(cardinality(web_improvements), 0) > 0 then 'website_upgrade'
      when web_status in ('owned', 'exists') then 'has_website'
      when web_status = 'broken' then 'broken_website'
      when web_status = 'ambiguous' then 'needs_review'
      when web_status = 'no_site_found' and (website_status = 'third_party_only' or coalesce(cardinality(overture_socials), 0) > 0) then 'social_only'
      when web_status = 'no_site_found' then 'likely_prospect'
      when coalesce(cardinality(overture_websites), 0) > 0 or website_status = 'website_candidate' then 'listed_website'
      else 'unchecked' end) stored,
  add column prospect_rank smallint generated always as (case
      when overture_status = 'permanently_closed' then 8
      when web_status = 'incomplete' then 5
      when web_status = 'owned' and web_url ~* '^https?://[^/]+\.(square\.site|wordpress\.com|weebly\.com|wixsite\.com|jimdosite\.com|webflow\.io)(/|$)'
        and coalesce(cardinality(web_improvements), 0) > 0 then 3
      when web_status in ('owned', 'exists') then 7
      when web_status = 'broken' then 2
      when web_status = 'ambiguous' then 4
      when web_status = 'no_site_found' and (website_status = 'third_party_only' or coalesce(cardinality(overture_socials), 0) > 0) then 1
      when web_status = 'no_site_found' then 0
      when coalesce(cardinality(overture_websites), 0) > 0 or website_status = 'website_candidate' then 6
      else 5 end) stored;
create index places_order on public.places (contact_rank, prospect_rank, name, id);
create index places_status on public.places (prospect_status, contact_rank);

create view public.place_search as select * from public.places;
revoke all on public.place_search from public, anon, authenticated;
create view public.active_places as select * from public.places where (select public.is_admin());
revoke all on public.active_places from public, anon;
grant select on public.active_places to authenticated;
create materialized view public.place_status_counts as
  select country, subdivision_code, prospect_status, count(*)::integer as places, count(*) filter (where has_email)::integer as with_email
  from public.places group by country, subdivision_code, prospect_status;
revoke all on public.place_status_counts from public, anon, authenticated;
create view public.prospect_counts as select * from public.place_status_counts where (select public.is_admin());
revoke all on public.prospect_counts from public, anon;
grant select on public.prospect_counts to authenticated;

-- Activation keeps upgrade leads (a confirmed free-builder site) instead of dropping them as "has a website", and
-- carries over retry counts and improvements.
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
      web_attempts = c.web_attempts, web_improvements = c.web_improvements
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

-- Saved leads: a website-upgrade verdict, and leads whose only overnight check timed out go back to unchecked.
alter table public.businesses drop constraint businesses_website_verdict_check;
alter table public.businesses add constraint businesses_website_verdict_check
  check (website_verdict in ('unchecked','no_website_found','third_party_only','unreachable','parked','owned','unrelated','ambiguous','upgrade'));
update public.businesses b set website_verdict = 'unchecked', verified_website = null, verified_at = null
  where b.website_verdict = 'ambiguous'
    and exists (select 1 from public.verification_checks v where v.business_id = b.id and v.method = 'bulk_check' and v.reasoning ilike '%timed out%')
    and not exists (select 1 from public.verification_checks v where v.business_id = b.id
                    and (v.method <> 'bulk_check' or v.reasoning not ilike '%timed out%'));

select public.refresh_place_search();
