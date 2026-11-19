-- With several regions indexed (170k+ businesses), computing prospect status, contact ranking and the
-- location list on every page view exceeded the 8 s API statement timeout. Precompute them in materialized
-- views that the import and enrichment jobs refresh, and expose them only to the administrator.

drop view public.place_locations;
drop view public.place_categories;
drop view public.active_places;

create materialized view public.place_search as
  select v.*,
    (v.email is not null or coalesce(cardinality(v.overture_emails), 0) > 0) as has_email,
    case
      when v.email is not null or coalesce(cardinality(v.overture_emails), 0) > 0 then 0
      when v.phone is not null or coalesce(cardinality(v.overture_phones), 0) > 0 then 1
      when v.website_status = 'third_party_only' or coalesce(cardinality(v.overture_socials), 0) > 0 then 2
      else 3
    end as contact_rank,
    case v.prospect_status
      when 'likely_prospect' then 0 when 'social_only' then 1 when 'broken_website' then 2 when 'needs_review' then 3
      when 'unchecked' then 4 when 'listed_website' then 5 when 'has_website' then 6 else 7
    end as prospect_rank
  from (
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
    left join public.place_checks c on c.identity = p.identity
  ) v;
create unique index place_search_id on public.place_search (id);
create index place_search_location on public.place_search (country, subdivision_code, city_id, category);
create index place_search_order on public.place_search (contact_rank, prospect_rank, name, id);
create index place_search_status on public.place_search (prospect_status, contact_rank);
create index place_search_identity on public.place_search (identity);
create index place_search_email on public.place_search (country, subdivision_code) where has_email;

create materialized view public.place_locations_mv as
  select country, subdivision_code, subdivision_name, city_id, city_name, county_name, count(*)::integer as places
  from public.place_search group by country, subdivision_code, subdivision_name, city_id, city_name, county_name;
create materialized view public.place_categories_mv as
  select country, category, count(*)::integer as places from public.place_search group by country, category;
create materialized view public.place_status_counts as
  select country, subdivision_code, prospect_status, count(*)::integer as places, count(*) filter (where has_email)::integer as with_email
  from public.place_search group by country, subdivision_code, prospect_status;

revoke all on public.place_search, public.place_locations_mv, public.place_categories_mv, public.place_status_counts from public, anon, authenticated;

-- Administrator-only views over the precomputed data (the view owner reads the materialized views).
create view public.active_places as select * from public.place_search where (select public.is_admin());
create view public.place_locations as select * from public.place_locations_mv where (select public.is_admin());
create view public.place_categories as select * from public.place_categories_mv where (select public.is_admin());
create view public.prospect_counts as select * from public.place_status_counts where (select public.is_admin());
revoke all on public.active_places, public.place_locations, public.place_categories, public.prospect_counts from public, anon;
grant select on public.active_places, public.place_locations, public.place_categories, public.prospect_counts to authenticated;

create function public.refresh_place_search() returns void
language plpgsql security definer set search_path = '' as $$
begin
  refresh materialized view concurrently public.place_search;
  refresh materialized view public.place_locations_mv;
  refresh materialized view public.place_categories_mv;
  refresh materialized view public.place_status_counts;
end;
$$;
revoke all on function public.refresh_place_search() from public, anon, authenticated;

-- Activating a dataset makes it searchable immediately.
create or replace function public.activate_dataset(target uuid, min_ratio numeric default 0.5) returns integer
language plpgsql set search_path = '' as $$
declare
  loaded public.datasets;
  previous public.datasets;
  total integer;
begin
  select * into loaded from public.datasets where id = target for update;
  if not found or loaded.status <> 'loading' then raise exception 'Dataset is not loading'; end if;
  select count(*) into total from public.places where dataset_id = target;
  if total = 0 then raise exception 'Refusing to activate an empty dataset'; end if;
  select * into previous from public.datasets where source = loaded.source and region = loaded.region and status = 'active' for update;
  if found and total < previous.record_count * min_ratio then
    raise exception 'Refusing to activate: % records is less than % of the previous % records', total, min_ratio, previous.record_count;
  end if;
  if found then
    update public.datasets set status = 'superseded' where id = previous.id;
    delete from public.places where dataset_id = previous.id;
  end if;
  update public.datasets set status = 'active', record_count = total, finished_at = now(), error = null where id = target;
  perform public.refresh_place_search();
  return total;
end;
$$;
