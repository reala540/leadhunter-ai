-- Stored discovery datasets: regional business catalogues imported from permitted open data
-- (OpenStreetMap extracts first, Overture Maps Places next). Searching them needs no live API.
-- The importer connects as the database owner; app users can only read active datasets.

create table public.datasets (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('osm_extract', 'overture')),
  region text not null check (region ~ '^[a-z0-9-]{2,60}$'),
  region_name text not null,
  status text not null default 'loading' check (status in ('loading', 'active', 'failed', 'superseded')),
  record_count integer not null default 0,
  source_url text not null,
  source_timestamp timestamptz,
  license text not null,
  attribution text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  error text
);
-- At most one active dataset per source and region.
create unique index datasets_one_active on public.datasets (source, region) where status = 'active';

create table public.places (
  id uuid primary key default gen_random_uuid(),
  dataset_id uuid not null references public.datasets on delete cascade,
  source text not null,
  source_id text not null,
  source_url text not null,
  identity text not null check (identity ~ '^[a-f0-9]{64}$'),
  name text not null check (length(name) between 1 and 300),
  category text not null,
  country text not null check (country in ('US', 'GB', 'CA', 'AU')),
  subdivision_code text,
  subdivision_name text,
  county_name text,
  city_id text,
  city_name text,
  address text not null default '',
  phone text,
  email text,
  website text,
  website_status text not null check (website_status in ('unknown', 'third_party_only', 'website_candidate')),
  lat double precision,
  lon double precision,
  observed_at timestamptz not null,
  unique (dataset_id, source, source_id)
);
create index places_filter on public.places (country, subdivision_code, city_id, category, website_status);
create index places_dataset on public.places (dataset_id);
create index places_identity on public.places (identity);

alter table public.datasets enable row level security;
alter table public.places enable row level security;
revoke all on public.datasets, public.places from anon, authenticated;
grant select on public.datasets, public.places to authenticated;
create policy read_datasets on public.datasets for select to authenticated using ((select public.is_admin()));
create policy read_places on public.places for select to authenticated using ((select public.is_admin()));

-- Only rows from active datasets are searchable.
create view public.active_places with (security_invoker = true) as
  select p.* from public.places p join public.datasets d on d.id = p.dataset_id where d.status = 'active';
create view public.place_locations with (security_invoker = true) as
  select country, subdivision_code, subdivision_name, city_id, city_name, county_name, count(*)::integer as places
  from public.active_places group by country, subdivision_code, subdivision_name, city_id, city_name, county_name;
create view public.place_categories with (security_invoker = true) as
  select country, category, count(*)::integer as places from public.active_places group by country, category;
revoke all on public.active_places, public.place_locations, public.place_categories from anon, authenticated;
grant select on public.active_places, public.place_locations, public.place_categories to authenticated;

-- Promote a fully loaded dataset. Refuses empty or sharply shrunken loads so a truncated or
-- interrupted refresh can never replace good indexed data. Run by the importer (database owner).
create function public.activate_dataset(target uuid, min_ratio numeric default 0.5) returns integer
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
  return total;
end;
$$;

create function public.fail_dataset(target uuid, reason text) returns void
language plpgsql set search_path = '' as $$
begin
  delete from public.places where dataset_id = target;
  update public.datasets set status = 'failed', finished_at = now(), error = left(reason, 1000)
    where id = target and status = 'loading';
end;
$$;
revoke all on function public.activate_dataset(uuid, numeric) from public, anon, authenticated;
revoke all on function public.fail_dataset(uuid, text) from public, anon, authenticated;

-- Save chosen catalogue records into the administrator's leads, recording which provider supplied them.
create function public.import_stored_businesses(records jsonb, total_scanned integer, invalid_rows integer, excluded_rows integer,
  source_license text, provider_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  import_job uuid;
begin
  if provider_name not in ('osm_extract', 'overture') then raise exception 'Unknown provider'; end if;
  if total_scanned < 1 or total_scanned > 500 then raise exception 'Invalid stored import size'; end if;
  import_job := public.import_businesses(records, total_scanned, invalid_rows, excluded_rows, source_license);
  update public.discovery_jobs set provider = provider_name where id = import_job and owner_id = auth.uid();
  return import_job;
end;
$$;
revoke all on function public.import_stored_businesses(jsonb, integer, integer, integer, text, text) from public, anon;
grant execute on function public.import_stored_businesses(jsonb, integer, integer, integer, text, text) to authenticated;
