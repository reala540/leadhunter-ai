-- Faster follow-ups and automatic approval.
--
-- Follow-ups: up to 30 per run (was 2). Cloudflare's free plan allows about 50 outside requests per run, so the steps
-- for many follow-ups are done in bulk: one call claims them all, one call records the results of up to 10.
--
-- Automatic approval ("Approve automatically" in Settings): the scheduled job approves drafts (first emails and
-- follow-ups) with the same checks as "Confirm & approve all drafts": you confirm in advance that UK businesses are
-- limited companies (unless you marked one as a sole trader or partnership) and that Canadian and Australian addresses
-- are published by the business. Every other check still applies; a draft that fails one stays a draft.

alter table public.owner_settings add column auto_approve boolean not null default false;
-- How many emails each scheduled run may send (follow-ups, and first emails), set by you in Settings: 1 to 30. Your daily
-- limit still caps the total over 24 hours.
alter table public.owner_settings add column per_run_limit integer not null default 30 check (per_run_limit between 1 and 30);

-- Follow-ups in their sending window now, at most how_many (same rules as before, which allowed 2).
create function public.scheduler_followups_due(scheduler_key text, how_many integer)
returns table (followup_id uuid, message_id uuid, step smallint, to_email text, subject text, body text, unsubscribe_token uuid,
               root_message_id uuid, root_thread text, root_gmail_message text, website_verdict text, business_name text,
               mode text, gmail_address text, gmail_token text, sender_name text, sender_business text, postal_address text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  target record;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and followups_enabled and followups_sending <> 'off') then return; end if;
  for target in select id, status from public.followups where owner_id = owner and status in ('drafted', 'approved') and window_end <= now() loop
    perform public.roll_followup_forward(target.id, case target.status when 'drafted' then 'Waiting for your approval'
      else 'Missed its sending window (the scheduled job did not reach it in time)' end);
  end loop;
  return query
    select f.id, m.id, f.step, m.to_email, m.subject, m.body, m.unsubscribe_token, r.id, r.gmail_thread_id, r.gmail_message_id,
           b.website_verdict, b.name, os.followups_sending, os.gmail_address, os.gmail_token, os.sender_name, os.business_name, os.postal_address
    from public.followups f
    join public.messages m on m.id = f.message_id
    join public.messages r on r.id = f.root_message_id
    join public.businesses b on b.id = f.business_id
    join public.owner_settings os on os.owner_id = f.owner_id
    where f.owner_id = owner and f.status = 'approved' and m.status = 'approved'
      and f.window_start <= now() and now() < f.window_end
    order by f.window_start, f.id limit least(greatest(how_many, 0), os.per_run_limit);
end;
$$;

-- Claims several follow-ups in one call (each with exactly the checks of scheduler_claim_followup).
create function public.scheduler_claim_followups(scheduler_key text, targets uuid[], dry_run boolean)
returns table (followup_id uuid, outcome text, label text, detail text)
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  if public.scheduler_owner(scheduler_key) is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  foreach target in array coalesce(targets, '{}') loop
    return query select target, c.outcome, c.label, c.detail from public.scheduler_claim_followup(scheduler_key, target, dry_run) c;
  end loop;
end;
$$;

-- Records several results in one call: [{target, result, gmail_message, gmail_thread, failure}].
create function public.scheduler_finish_followups(scheduler_key text, results jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  item jsonb;
  done integer := 0;
begin
  if public.scheduler_owner(scheduler_key) is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  for item in select * from jsonb_array_elements(coalesce(results, '[]')) loop
    perform public.scheduler_finish_followup(scheduler_key, (item->>'target')::uuid, item->>'result', item->>'gmail_message',
      item->>'gmail_thread', item->>'failure');
    done := done + 1;
  end loop;
  return done;
end;
$$;

create function public.scheduler_postpone_followups(scheduler_key text, targets uuid[], why text) returns void
language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  if public.scheduler_owner(scheduler_key) is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  foreach target in array coalesce(targets, '{}') loop
    perform public.scheduler_postpone_followup(scheduler_key, target, why);
  end loop;
end;
$$;

-- ---------- Automatic approval ----------

-- The facts the eligibility check needs, for the oldest drafts (nothing while automatic approval is off).
create function public.scheduler_drafts_to_approve(scheduler_key text, how_many integer)
returns table (message_id uuid, sequence_step smallint, business_name text, to_email text, country text, review_status text, website_verdict text,
               entity_type text, contact_status text, contact_source text, contact_no_marketing boolean, suppressed boolean,
               confirmed_website text, conflict text, sender_name text, sender_business text, postal_address text)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and auto_approve) then return; end if;
  return query
    select m.id, m.sequence_step, b.name, m.to_email, b.country, b.review_status, b.website_verdict, b.entity_type,
           c.status, c.source, c.no_marketing_notice,
           exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = m.to_email),
           case when w.verdict = 'official_website' then coalesce(w.url, 'confirmed') end,
           public.outreach_conflict(m.business_id, m.to_email, m.id, 'approve'),
           os.sender_name, os.business_name, os.postal_address
    from public.messages m
    join public.businesses b on b.id = m.business_id
    join public.owner_settings os on os.owner_id = m.owner_id
    left join lateral (select bc.status, bc.source, bc.no_marketing_notice from public.business_contacts bc
                       where bc.business_id = m.business_id and bc.kind = 'email' and bc.value = m.to_email limit 1) c on true
    -- Your own finding always wins; without one, the latest deep-research result counts (as on the lead's page).
    left join lateral (select vc.verdict, vc.url from public.verification_checks vc
                       where vc.business_id = m.business_id
                         and vc.verdict in ('official_website', 'not_official', 'social_or_directory', 'no_official_found')
                         and (vc.kind = 'manual' or vc.method = 'deep_research')
                       order by (vc.kind = 'manual') desc, vc.checked_at desc limit 1) w on true
    where m.owner_id = owner and m.status = 'draft'
    order by m.created_at, m.id limit least(greatest(how_many, 0), 300);
end;
$$;

-- Approves the drafts the app found eligible: [{id, eligibility}]. Only drafts change; returns how many were approved.
create function public.scheduler_approve_drafts(scheduler_key text, decisions jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  item jsonb;
  done integer := 0;
  changed integer;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and auto_approve) then return 0; end if;
  for item in select * from jsonb_array_elements(coalesce(decisions, '[]')) loop
    update public.messages set status = 'approved', eligibility = item->'eligibility'
      where id = (item->>'id')::uuid and owner_id = owner and status = 'draft';
    get diagnostics changed = row_count;
    done := done + changed;
  end loop;
  return done;
end;
$$;

-- First emails: the next ones to send automatically, at most your per-run number and what is left of your daily limit.
create or replace function public.scheduler_first_emails(scheduler_key text, how_many integer)
returns table (message_id uuid, to_email text, website_verdict text, sends_left integer)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  left_today integer;
  per_run integer;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.owner_settings where owner_id = owner and auto_send) then return; end if;
  select coalesce(os.daily_limit, 50) - public.sends_counted(owner) - public.followup_slots_kept(owner), os.per_run_limit
    into left_today, per_run from public.owner_settings os where os.owner_id = owner;
  if coalesce(left_today, 0) <= 0 then return; end if;
  return query select m.id, m.to_email, b.website_verdict, left_today from public.messages m join public.businesses b on b.id = m.business_id
    where m.owner_id = owner and m.status = 'approved' and m.sequence_step = 0
    order by m.approved_at, m.id limit least(greatest(how_many, 0), left_today, per_run);
end;
$$;

-- Claims several first emails in one call (each with exactly the checks of the Send button). A refused one comes back
-- with its reason instead of stopping the others.
create function public.scheduler_claim_messages(scheduler_key text, targets uuid[])
returns table (message_id uuid, to_email text, subject text, body text, label text, failure text)
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  target uuid;
  claimed record;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  foreach target in array coalesce(targets, '{}') loop
    begin
      select * into claimed from public.claim_first_email(owner, target);
      return query select target, claimed.to_email, claimed.subject, claimed.body, claimed.label, null::text;
    exception when others then
      -- Refused for good (already emailed, unsubscribed, excluded): out of the queue, so it never blocks the rest.
      if sqlerrm ~ '^Not sent:|Recipient is suppressed|excluded from outreach' then
        update public.messages set status = 'cancelled', error = left(sqlerrm, 500)
          where id = target and owner_id = owner and status = 'approved' and sequence_step = 0;
      end if;
      return query select target, null::text, null::text, null::text, null::text, sqlerrm;
    end;
  end loop;
end;
$$;

-- Records several first-email results in one call: [{id, outcome, gmail_message, gmail_thread, failure}], outcome being
-- delivered, failed (Gmail refused it) or retry (nothing was sent: back in the queue).
create function public.scheduler_finish_messages(scheduler_key text, results jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  item jsonb;
  done integer := 0;
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  for item in select * from jsonb_array_elements(coalesce(results, '[]')) loop
    begin
      if item->>'outcome' = 'retry' then
        perform public.release_first_email(owner, (item->>'id')::uuid, item->>'failure');
      else
        perform public.finish_first_email(owner, (item->>'id')::uuid, item->>'outcome' = 'delivered', item->>'gmail_message',
          item->>'gmail_thread', item->>'failure');
      end if;
      done := done + 1;
    exception when others then null;  -- already recorded: left as it is
    end;
  end loop;
  return done;
end;
$$;

-- Your per-run number, set in Settings.
create function public.set_per_run_limit(per_run integer) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  if per_run is null or per_run < 1 or per_run > 30 then raise exception 'Emails per run must be from 1 to 30'; end if;
  update public.owner_settings set per_run_limit = per_run where owner_id = auth.uid();
end;
$$;
revoke all on function public.set_per_run_limit(integer) from public, anon;
grant execute on function public.set_per_run_limit(integer) to authenticated;

do $$
declare fn text;
begin
  foreach fn in array array['scheduler_claim_messages(text, uuid[])', 'scheduler_finish_messages(text, jsonb)', 'scheduler_followups_due(text, integer)', 'scheduler_claim_followups(text, uuid[], boolean)',
                            'scheduler_finish_followups(text, jsonb)', 'scheduler_postpone_followups(text, uuid[], text)',
                            'scheduler_drafts_to_approve(text, integer)', 'scheduler_approve_drafts(text, jsonb)'] loop
    execute format('revoke all on function public.%s from public', fn);
    execute format('grant execute on function public.%s to anon, authenticated', fn);
  end loop;
end $$;
