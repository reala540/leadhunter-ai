-- Follow-ups, stage 1 (tests only): lets the app's scheduled job prove it works before any follow-up is built.
-- The job runs on Cloudflare's timer with no logged-in user, so it identifies itself with a scheduler key (derived from
-- LEADHUNTER_SECRET, which only the app knows). The database keeps only a hash of that key, registered by you from
-- Settings. With the key the job can do exactly three things: record a heartbeat, start a Gmail test you asked for,
-- and record that test's result. Nothing existing is changed.

create table public.scheduler_keys (
  owner_id uuid primary key references public.profiles on delete cascade,
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
alter table public.scheduler_keys enable row level security;
revoke all on public.scheduler_keys from anon, authenticated;

create table public.scheduler_heartbeats (
  id bigint generated always as identity primary key,
  owner_id uuid not null references public.profiles on delete cascade,
  source text not null check (source in ('cloudflare', 'github')),
  cron text,
  version text,
  ran_at timestamptz not null default now(),
  details jsonb not null default '{}'
);
create index scheduler_heartbeats_recent on public.scheduler_heartbeats (owner_id, ran_at desc);

create table public.scheduler_tests (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  kind text not null check (kind in ('gmail')),
  status text not null default 'requested' check (status in ('requested', 'running', 'passed', 'failed')),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  result jsonb not null default '{}'
);
create index scheduler_tests_recent on public.scheduler_tests (owner_id, requested_at desc);
-- At most one Gmail test waiting or running at a time.
create unique index scheduler_tests_one_open on public.scheduler_tests (owner_id, kind) where status in ('requested', 'running');

do $$
declare table_name text;
begin
  foreach table_name in array array['scheduler_heartbeats', 'scheduler_tests'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format('grant select on public.%I to authenticated', table_name);
    execute format('create policy read_owned on public.%I for select to authenticated using (owner_id = (select auth.uid()))', table_name);
  end loop;
end;
$$;

-- You (signed in) register the scheduler key's hash; the key itself never reaches the database.
create function public.scheduler_register(key_hash text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  insert into public.scheduler_keys (owner_id, key_hash) values (auth.uid(), lower(key_hash))
    on conflict (owner_id) do update set key_hash = excluded.key_hash, created_at = now();
end;
$$;
revoke all on function public.scheduler_register(text) from public, anon;
grant execute on function public.scheduler_register(text) to authenticated;

-- Whose scheduler key this is (null for a wrong key). Internal only.
create function public.scheduler_owner(scheduler_key text) returns uuid
language sql stable security definer set search_path = '' as $$
  select owner_id from public.scheduler_keys
  where length(coalesce(scheduler_key, '')) >= 32 and key_hash = encode(sha256(convert_to(scheduler_key, 'UTF8')), 'hex');
$$;
revoke all on function public.scheduler_owner(text) from public, anon, authenticated;

-- Called by the scheduled job on every run. Returns whether a Gmail test is waiting.
create function public.scheduler_heartbeat(scheduler_key text, source text, cron text, version text, details jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  insert into public.scheduler_heartbeats (owner_id, source, cron, version, details)
    values (owner, source, left(cron, 40), left(version, 120), coalesce(details, '{}'));
  delete from public.scheduler_heartbeats where owner_id = owner and ran_at < now() - interval '30 days';
  -- A test that started but never reported back (the job was cut off) is failed, so it can be run again.
  update public.scheduler_tests set status = 'failed', finished_at = now(),
      result = result || jsonb_build_object('error', 'The scheduled job stopped before finishing (timed out or cut off).')
    where owner_id = owner and status = 'running' and started_at < now() - interval '20 minutes';
  return jsonb_build_object('gmail_test_waiting',
    exists(select 1 from public.scheduler_tests where owner_id = owner and kind = 'gmail' and status = 'requested'));
end;
$$;
revoke all on function public.scheduler_heartbeat(text, text, text, text, jsonb) from public;
grant execute on function public.scheduler_heartbeat(text, text, text, text, jsonb) to anon, authenticated;

-- Takes the waiting Gmail test (only one job can take it) and returns what the test needs: your Gmail address, the
-- stored Gmail login (still encrypted; only the app can decrypt it) and the conversation of your latest sent email.
create function public.scheduler_gmail_test_start(scheduler_key text)
returns table (test_id uuid, gmail_address text, gmail_token text, sample_thread text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  taken uuid;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.scheduler_tests t set status = 'running', started_at = now()
    where t.id = (select s.id from public.scheduler_tests s where s.owner_id = owner and s.kind = 'gmail' and s.status = 'requested'
                  order by s.requested_at limit 1 for update skip locked)
    returning t.id into taken;
  if taken is null then return; end if;
  return query select taken, os.gmail_address, os.gmail_token,
    (select m.gmail_thread_id from public.messages m where m.owner_id = owner and m.status = 'sent' and m.gmail_thread_id is not null
       order by m.sent_at desc limit 1)
    from public.owner_settings os where os.owner_id = owner;
end;
$$;
revoke all on function public.scheduler_gmail_test_start(text) from public;
grant execute on function public.scheduler_gmail_test_start(text) to anon, authenticated;

create function public.scheduler_gmail_test_finish(scheduler_key text, test_id uuid, passed boolean, result jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  update public.scheduler_tests set status = case when passed then 'passed' else 'failed' end, finished_at = now(),
      result = coalesce(scheduler_gmail_test_finish.result, '{}')
    where id = test_id and owner_id = owner and status = 'running';
end;
$$;
revoke all on function public.scheduler_gmail_test_finish(text, uuid, boolean, jsonb) from public;
grant execute on function public.scheduler_gmail_test_finish(text, uuid, boolean, jsonb) to anon, authenticated;

-- You ask for a Gmail test from Settings; the next scheduled run carries it out.
create function public.request_gmail_test() returns uuid
language plpgsql security definer set search_path = '' as $$
declare created uuid;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  insert into public.scheduler_tests (owner_id, kind) values (auth.uid(), 'gmail')
    on conflict (owner_id, kind) where status in ('requested', 'running') do nothing
    returning id into created;
  return created;
end;
$$;
revoke all on function public.request_gmail_test() from public, anon;
grant execute on function public.request_gmail_test() to authenticated;
