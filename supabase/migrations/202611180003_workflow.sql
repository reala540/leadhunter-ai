-- Phase 1–4 workflow: review, verification, jobs, outreach and sales.
-- Every table is owned by the administrator, protected by RLS, and writable only by provisioned profiles.

create function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.profiles where id = (select auth.uid()));
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

alter table public.businesses
  add column review_status text not null default 'new'
    check (review_status in ('new','reviewing','qualified','poor_fit','do_not_contact')),
  add column stage text not null default 'prospect'
    check (stage in ('prospect','contacted','replied','interested','proposal','won','lost')),
  add column website_verdict text not null default 'unchecked'
    check (website_verdict in ('unchecked','no_website_found','third_party_only','unreachable','parked','owned','unrelated','ambiguous')),
  add column verified_website text,
  add column verified_at timestamptz,
  add column entity_type text not null default 'unknown'
    check (entity_type in ('unknown','corporate','sole_trader')),
  add column notes text not null default '' check (length(notes) <= 4000),
  add column updated_at timestamptz not null default now();
create index businesses_review on public.businesses (owner_id, review_status, website_verdict);
create index businesses_stage on public.businesses (owner_id, stage);

grant update (review_status, stage, website_verdict, verified_website, verified_at, entity_type, notes, updated_at)
  on public.businesses to authenticated;
create policy update_owned on public.businesses for update to authenticated
  using (owner_id = (select auth.uid()) and (select public.is_admin()))
  with check (owner_id = (select auth.uid()));

-- Audit history for review, pipeline, verification and outreach events.
create table public.lead_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  kind text not null check (kind in ('review','stage','verification','contact','note','outreach','reply','deal')),
  detail jsonb not null default '{}',
  created_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index lead_events_recent on public.lead_events (owner_id, business_id, created_at desc);

create function public.audit_business_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.review_status is distinct from old.review_status then
    insert into public.lead_events (owner_id, business_id, kind, detail)
      values (new.owner_id, new.id, 'review', jsonb_build_object('from', old.review_status, 'to', new.review_status));
  end if;
  if new.stage is distinct from old.stage then
    insert into public.lead_events (owner_id, business_id, kind, detail)
      values (new.owner_id, new.id, 'stage', jsonb_build_object('from', old.stage, 'to', new.stage));
  end if;
  if new.website_verdict is distinct from old.website_verdict or new.verified_website is distinct from old.verified_website then
    insert into public.lead_events (owner_id, business_id, kind, detail)
      values (new.owner_id, new.id, 'verification', jsonb_build_object('from', old.website_verdict, 'to', new.website_verdict,
        'website', new.verified_website));
  end if;
  if new.notes is distinct from old.notes then
    insert into public.lead_events (owner_id, business_id, kind, detail) values (new.owner_id, new.id, 'note', '{}');
  end if;
  new.updated_at := now();
  return new;
end;
$$;
create trigger businesses_audit before update on public.businesses
  for each row execute function public.audit_business_change();

-- Every website or contact check, with its URL, method, verdict and reasoning.
create table public.verification_checks (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  kind text not null check (kind in ('website','contact','manual')),
  method text not null check (method in ('source_link','domain_guess','web_search','site_page','manual')),
  url text,
  verdict text not null check (length(verdict) between 1 and 40),
  reasoning text not null check (length(reasoning) <= 2000),
  signals jsonb not null default '{}',
  checked_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index verification_checks_recent on public.verification_checks (owner_id, business_id, checked_at desc);

-- Public contacts with their provenance and corroboration status.
create table public.business_contacts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  kind text not null check (kind in ('email','phone')),
  value text not null check (length(value) between 3 and 320),
  source text not null check (source in ('listing','website','manual')),
  source_url text,
  status text not null default 'source_listed'
    check (status in ('source_listed','corroborated','conflict','confirmed','rejected')),
  no_marketing_notice boolean not null default false,
  observed_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade,
  unique (owner_id, business_id, kind, value)
);

-- Cancellable, resumable background work processed in small steps.
create table public.work_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  kind text not null check (kind in ('verify')),
  status text not null default 'queued' check (status in ('queued','running','completed','cancelled')),
  total integer not null check (total between 1 and 500),
  processed integer not null default 0,
  failed integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index work_jobs_recent on public.work_jobs (owner_id, created_at desc);
create table public.work_job_items (
  job_id uuid not null references public.work_jobs on delete cascade,
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  status text not null default 'pending' check (status in ('pending','done','failed')),
  attempts integer not null default 0,
  error text,
  updated_at timestamptz not null default now(),
  primary key (job_id, business_id),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);

-- Sender identity, sending limits and the encrypted Gmail token.
create table public.owner_settings (
  owner_id uuid primary key references public.profiles on delete cascade,
  sender_name text not null default '' check (length(sender_name) <= 120),
  business_name text not null default '' check (length(business_name) <= 160),
  postal_address text not null default '' check (length(postal_address) <= 400),
  offer text not null default '' check (length(offer) <= 1000),
  daily_limit integer not null default 20 check (daily_limit between 1 and 200),
  gmail_address text,
  gmail_token text,
  updated_at timestamptz not null default now()
);

create table public.suppressions (
  owner_id uuid not null references public.profiles on delete cascade,
  email text not null check (email = lower(email) and length(email) between 3 and 320),
  reason text not null check (reason in ('unsubscribed','manual','bounced','complaint')),
  created_at timestamptz not null default now(),
  primary key (owner_id, email)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  to_email text not null check (to_email = lower(to_email) and length(to_email) between 3 and 320),
  subject text not null check (length(subject) between 1 and 200),
  body text not null check (length(body) between 1 and 8000),
  generated_by text not null check (generated_by in ('template','ai')),
  status text not null default 'draft' check (status in ('draft','approved','sending','sent','failed','cancelled')),
  eligibility jsonb not null default '{}',
  unsubscribe_token uuid not null default gen_random_uuid() unique,
  approved_at timestamptz,
  sent_at timestamptz,
  gmail_message_id text,
  gmail_thread_id text,
  replied_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index messages_recent on public.messages (owner_id, status, created_at desc);

-- Enforce the approval workflow in the database, independently of the application.
create function public.guard_message() returns trigger
language plpgsql set search_path = '' as $$
declare internal boolean := coalesce(current_setting('leadhunter.send', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'Messages start as drafts'; end if;
    return new;
  end if;
  if old.status in ('sending','sent') and not internal then raise exception 'Sent messages are immutable'; end if;
  if old.status = 'approved' and (new.subject, new.body, new.to_email) is distinct from (old.subject, old.body, old.to_email) then
    raise exception 'Approved messages cannot be edited; cancel and redraft instead';
  end if;
  if new.status in ('sending','sent','failed') and new.status is distinct from old.status and not internal then
    raise exception 'Only the send workflow can change delivery status';
  end if;
  if new.status = 'approved' and old.status <> 'approved' then
    if old.status <> 'draft' then raise exception 'Only drafts can be approved'; end if;
    new.approved_at := now();
  end if;
  if new.status = 'draft' and old.status <> 'draft' then raise exception 'Messages cannot return to draft'; end if;
  return new;
end;
$$;
create trigger messages_guard before insert or update on public.messages
  for each row execute function public.guard_message();

create table public.deals (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles on delete cascade,
  business_id uuid not null,
  title text not null check (length(title) between 1 and 200),
  amount_cents bigint not null check (amount_cents between 0 and 100000000),
  currency text not null check (currency in ('USD','GBP','CAD','AUD')),
  status text not null default 'open' check (status in ('open','won','lost')),
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (owner_id, business_id) references public.businesses (owner_id, id) on delete cascade
);
create index deals_recent on public.deals (owner_id, status, created_at desc);

create function public.audit_deal() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    new.closed_at := case when new.status = 'open' then null else now() end;
  end if;
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (new.owner_id, new.business_id, 'deal', jsonb_build_object('title', new.title, 'status', new.status,
      'amount_cents', new.amount_cents, 'currency', new.currency));
  return new;
end;
$$;
create trigger deals_audit before insert or update on public.deals
  for each row execute function public.audit_deal();

do $$
declare table_name text;
begin
  foreach table_name in array array['lead_events','verification_checks','business_contacts','work_jobs','work_job_items',
      'owner_settings','suppressions','messages','deals'] loop
    execute format('alter table public.%I enable row level security', table_name);
    execute format('revoke all on public.%I from anon, authenticated', table_name);
    execute format('grant select on public.%I to authenticated', table_name);
    execute format('create policy read_owned on public.%I for select to authenticated using (owner_id = (select auth.uid()))', table_name);
  end loop;
  foreach table_name in array array['verification_checks','business_contacts','work_jobs','work_job_items',
      'owner_settings','suppressions','messages','deals'] loop
    execute format('grant insert, update on public.%I to authenticated', table_name);
    execute format('create policy insert_owned on public.%I for insert to authenticated with check (owner_id = (select auth.uid()) and (select public.is_admin()))', table_name);
    execute format('create policy update_owned on public.%I for update to authenticated using (owner_id = (select auth.uid()) and (select public.is_admin())) with check (owner_id = (select auth.uid()))', table_name);
  end loop;
  foreach table_name in array array['suppressions','business_contacts'] loop
    execute format('grant delete on public.%I to authenticated', table_name);
    execute format('create policy delete_owned on public.%I for delete to authenticated using (owner_id = (select auth.uid()) and (select public.is_admin()))', table_name);
  end loop;
end;
$$;
-- Generated delivery columns are only written by the send workflow.
revoke update on public.messages from authenticated;
grant update (subject, body, to_email, status, eligibility) on public.messages to authenticated;

-- Atomically claim an approved message for delivery after suppression, review and daily-limit checks.
create function public.claim_message(message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid)
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  msg public.messages;
  sent_today integer;
  sending_limit integer;
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('send:' || current_owner::text, 0));
  select * into msg from public.messages m where m.id = message_id and m.owner_id = current_owner for update;
  if not found then raise exception 'Message not found'; end if;
  if msg.status <> 'approved' or msg.approved_at is null then raise exception 'Message is not approved'; end if;
  if exists(select 1 from public.suppressions s where s.owner_id = current_owner and s.email = msg.to_email) then
    raise exception 'Recipient is suppressed';
  end if;
  if exists(select 1 from public.businesses b where b.owner_id = current_owner and b.id = msg.business_id
      and b.review_status in ('do_not_contact','poor_fit')) then
    raise exception 'Business is excluded from outreach';
  end if;
  select coalesce((select os.daily_limit from public.owner_settings os where os.owner_id = current_owner), 20) into sending_limit;
  select count(*) into sent_today from public.messages m where m.owner_id = current_owner
    and m.status in ('sending','sent') and coalesce(m.sent_at, now()) > now() - interval '24 hours';
  if sent_today >= sending_limit then raise exception 'Daily sending limit reached'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending' where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token;
end;
$$;

create function public.finish_message(message_id uuid, delivered boolean, gmail_message text, gmail_thread text, failure text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  target uuid;
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = case when delivered then 'sent' else 'failed' end,
      sent_at = case when delivered then now() else null end,
      gmail_message_id = gmail_message, gmail_thread_id = gmail_thread, error = left(failure, 500)
    where m.id = message_id and m.owner_id = current_owner and m.status = 'sending'
    returning m.business_id into target;
  if target is null then raise exception 'Message is not being sent'; end if;
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (current_owner, target, 'outreach', jsonb_build_object('message', message_id, 'delivered', delivered));
  if delivered then
    update public.businesses set stage = 'contacted' where owner_id = current_owner and id = target and stage = 'prospect';
  end if;
end;
$$;

create function public.record_reply(message_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  target uuid;
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set replied_at = now()
    where m.id = message_id and m.owner_id = current_owner and m.status = 'sent' and m.replied_at is null
    returning m.business_id into target;
  if target is null then return; end if;
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (current_owner, target, 'reply', jsonb_build_object('message', message_id));
  update public.businesses set stage = 'replied' where owner_id = current_owner and id = target and stage in ('prospect','contacted');
end;
$$;

-- Public opt-out using the unguessable per-message token included in each email.
create function public.unsubscribe(token uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare msg public.messages;
begin
  select * into msg from public.messages where unsubscribe_token = token;
  if not found then return false; end if;
  insert into public.suppressions (owner_id, email, reason) values (msg.owner_id, msg.to_email, 'unsubscribed')
    on conflict (owner_id, email) do nothing;
  return true;
end;
$$;

revoke all on function public.claim_message(uuid) from public, anon;
revoke all on function public.finish_message(uuid,boolean,text,text,text) from public, anon;
revoke all on function public.record_reply(uuid) from public, anon;
revoke all on function public.unsubscribe(uuid) from public;
grant execute on function public.claim_message(uuid) to authenticated;
grant execute on function public.finish_message(uuid,boolean,text,text,text) to authenticated;
grant execute on function public.record_reply(uuid) to authenticated;
grant execute on function public.unsubscribe(uuid) to anon, authenticated;
revoke all on function public.audit_business_change() from public, anon, authenticated;
revoke all on function public.audit_deal() from public, anon, authenticated;
revoke all on function public.guard_message() from public, anon, authenticated;
