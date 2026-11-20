-- Discover loads countries and states from this small summary and cities only for the chosen state, so the page
-- stays small and fast as more states are added.
create materialized view public.place_subdivisions_mv as
  select country, subdivision_code, max(subdivision_name) as subdivision_name, count(*)::integer as places
  from public.places group by country, subdivision_code;
revoke all on public.place_subdivisions_mv from public, anon, authenticated;
create view public.place_subdivisions as select * from public.place_subdivisions_mv where (select public.is_admin());
revoke all on public.place_subdivisions from public, anon;
grant select on public.place_subdivisions to authenticated;
create index place_locations_mv_subdivision on public.place_locations_mv (subdivision_code);

create or replace function public.refresh_place_search() returns void
language plpgsql security definer set search_path = '' as $$
begin
  refresh materialized view public.place_locations_mv;
  refresh materialized view public.place_categories_mv;
  refresh materialized view public.place_status_counts;
  refresh materialized view public.place_subdivisions_mv;
end;
$$;
revoke all on function public.refresh_place_search() from public, anon, authenticated;
