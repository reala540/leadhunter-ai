-- Minimal stand-in for the Supabase roles and auth schema, for testing migrations on plain PostgreSQL.
do $$ begin create role authenticated; exception when duplicate_object then null; end $$;
do $$ begin create role anon; exception when duplicate_object then null; end $$;
create schema auth;
create table auth.users (id uuid primary key);
-- As in Supabase: the user id from either form of the request's claims.
create function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid;
$$;
grant usage on schema auth to authenticated, anon;
