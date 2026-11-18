create table public.osm_request_limits (
  owner_id uuid primary key references public.profiles on delete cascade,
  last_request_at timestamptz not null
);

alter table public.osm_request_limits enable row level security;
revoke all on public.osm_request_limits from anon, authenticated;

create function public.reserve_osm_request()
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
begin
  if current_owner is null or not exists(select 1 from public.profiles where id = current_owner) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  insert into public.osm_request_limits (owner_id, last_request_at)
    values (current_owner, clock_timestamp())
    on conflict (owner_id) do update set last_request_at = excluded.last_request_at
    where public.osm_request_limits.last_request_at <= excluded.last_request_at - interval '60 seconds';
  return found;
end;
$$;

create function public.import_osm_businesses(records jsonb, total_scanned integer, invalid_rows integer, excluded_rows integer)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  import_job uuid;
begin
  if total_scanned < 1 or total_scanned > 100 then
    raise exception 'Invalid OpenStreetMap import size';
  end if;
  import_job := public.import_businesses(records, total_scanned, invalid_rows, excluded_rows,
    'OpenStreetMap contributors — Open Database License (ODbL)');
  update public.discovery_jobs set provider = 'openstreetmap' where id = import_job and owner_id = auth.uid();
  return import_job;
end;
$$;

revoke all on function public.reserve_osm_request() from public, anon;
grant execute on function public.reserve_osm_request() to authenticated;
revoke all on function public.import_osm_businesses(jsonb,integer,integer,integer) from public, anon;
grant execute on function public.import_osm_businesses(jsonb,integer,integer,integer) to authenticated;
