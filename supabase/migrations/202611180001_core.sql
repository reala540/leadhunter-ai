create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
create policy read_own_profile on public.profiles for select to authenticated using (id = (select auth.uid()));

create table public.businesses (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  identity text not null check (identity ~ '^[a-f0-9]{64}$'),
  name text not null, country text not null check (country in ('US', 'GB', 'CA', 'AU')),
  region text not null, city text not null, category text not null, address text not null,
  website text, email text, phone text,
  website_status text not null check (website_status in ('unknown','third_party_only','website_candidate')),
  discovered_at timestamptz not null default now(),
  unique (owner_id, identity),
  unique (owner_id, id)
);
create index businesses_recent on public.businesses (owner_id, discovered_at desc, id);
create table public.discovery_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  provider text not null default 'csv',
  status text not null default 'completed' check (status in ('completed')),
  scanned integer not null check (scanned between 1 and 500),
  imported integer not null default 0,
  rejected integer not null check (rejected >= 0),
  excluded integer not null check (excluded >= 0),
  deduplicated integer not null default 0,
  source_license text not null check (length(source_license) between 1 and 200),
  created_at timestamptz not null default now(),
  unique (owner_id, id)
);
create index discovery_jobs_recent on public.discovery_jobs (owner_id, created_at desc);
create table public.business_sources (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  business_id uuid not null,
  job_id uuid not null,
  source_url text not null,
  source_id text not null,
  observation text not null check (observation ~ '^[a-f0-9]{64}$'),
  evidence jsonb not null,
  collected_at timestamptz not null default now(),
  foreign key (owner_id,business_id) references public.businesses (owner_id,id) on delete cascade,
  foreign key (owner_id,job_id) references public.discovery_jobs (owner_id,id) on delete cascade,
  unique (owner_id,business_id,observation,job_id)
);
create index business_sources_recent on public.business_sources (owner_id,business_id,collected_at desc);

do $$
declare table_name text;
begin
  foreach table_name in array array['businesses','discovery_jobs','business_sources'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format('grant select on public.%I to authenticated', table_name);
    execute format('create policy read_owned on public.%I for select to authenticated using (owner_id = (select auth.uid()))', table_name);
  end loop;
end;
$$;

create function public.import_businesses(records jsonb, total_scanned integer, invalid_rows integer, excluded_rows integer, source_license text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  import_job uuid;
  current_business uuid;
  imported_rows integer := 0;
  duplicate_rows integer := 0;
  record jsonb;
begin
  if current_owner is null or not exists(select 1 from public.profiles where id = current_owner) then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  if records is null or jsonb_typeof(records) <> 'array' or jsonb_array_length(records) > 500
     or octet_length(records::text) > 1048576
     or jsonb_array_length(records) + invalid_rows + excluded_rows <> total_scanned then
    raise exception 'Invalid import';
  end if;
  -- Serialize writes for this owner so concurrent imports count existing rows consistently.
  perform pg_advisory_xact_lock(hashtextextended(current_owner::text, 0));
  insert into public.discovery_jobs (owner_id, scanned, rejected, excluded, source_license)
    values (current_owner, total_scanned, invalid_rows, excluded_rows, source_license)
    returning id into import_job;
  for record in select value from jsonb_array_elements(records) loop
    insert into public.businesses (owner_id,identity,name,country,region,city,category,address,website,email,phone,website_status)
      values (current_owner,record->>'identity',record->>'name',record->>'country',record->>'region',record->>'city',
        record->>'category',record->>'address',record->>'website',record->>'email',record->>'phone',record->>'website_status')
      on conflict (owner_id,identity) do nothing returning id into current_business;
    if current_business is null then
      select id into strict current_business from public.businesses where owner_id = current_owner and identity = record->>'identity';
      duplicate_rows := duplicate_rows + 1;
    else
      imported_rows := imported_rows + 1;
    end if;
    insert into public.business_sources (owner_id,business_id,job_id,source_url,source_id,observation,evidence)
      values (current_owner,current_business,import_job,record->>'source_url',record->>'source_id',record->>'observation',
        record - array['identity','observation','source_url','source_id'])
      on conflict (owner_id,business_id,observation,job_id) do nothing;
  end loop;
  update public.discovery_jobs set imported = imported_rows, deduplicated = duplicate_rows where id = import_job;
  return import_job;
end;
$$;
revoke all on function public.import_businesses(jsonb,integer,integer,integer,text) from public, anon;
grant execute on function public.import_businesses(jsonb,integer,integer,integer,text) to authenticated;
