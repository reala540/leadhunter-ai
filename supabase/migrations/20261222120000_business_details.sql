-- Richer drafts: what the map records about each business (cuisine, precise kind of shop or trade, takeaway,
-- delivery, outdoor seating, drive-through, whether it lists opening hours; Overture Maps' precise category) is kept
-- with the stored business and carried to its lead, so emails can be specific without guessing.

alter table public.places add column if not exists details jsonb;
alter table public.businesses add column if not exists details jsonb;

CREATE OR REPLACE FUNCTION public.repair_lead_evidence(only_leads uuid[] DEFAULT NULL::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  contacts_added integer;
  verdicts_set integer;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Not allowed'; end if;

  -- The best stored copy of each saved lead's business.
  drop table if exists repair_source;
  create temporary table repair_source on commit drop as
    select distinct on (b.id) b.id as business_id, b.owner_id, b.website_verdict, p.*
    from public.businesses b
    join public.places p on p.identity = b.identity
    join public.datasets d on d.id = p.dataset_id and d.status = 'active'
    where only_leads is null or b.id = any(only_leads)
    order by b.id, p.web_checked_at desc nulls last;

  with found as (
    select s.owner_id, s.business_id, 'email' as kind, lower(trim(e)) as value, src as source, s.source_url
    from repair_source s,
      lateral (select s.email as e, 'listing' as src union all select unnest(s.overture_emails), 'overture') x
    where e is not null and lower(trim(e)) ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
    union all
    select s.owner_id, s.business_id, 'social', trim(u), src, case when src = 'listing' then s.source_url else trim(u) end
    from repair_source s,
      lateral (select case when s.website_status = 'third_party_only' then s.website end as u, 'listing' as src
               union all select unnest(s.overture_socials), 'overture') x
    where u ~* '^https?://'
    union all
    select s.owner_id, s.business_id, 'phone', n, src, s.source_url
    from repair_source s,
      lateral (select ph, src, regexp_replace(ph, '\D', '', 'g') as digits
               from (select s.phone as ph, 'listing' as src union all select unnest(s.overture_phones), 'overture') y where ph is not null) x,
      lateral (select case
          when trim(ph) like '+%' and length(digits) between 8 and 15 then '+' || digits
          when s.country in ('US', 'CA') and length(digits) = 10 then '+1' || digits
          when s.country in ('US', 'CA') and length(digits) = 11 and digits like '1%' then '+' || digits
          when s.country = 'GB' and length(digits) = 11 and digits like '0%' then '+44' || substr(digits, 2)
          when s.country = 'AU' and length(digits) = 10 and digits like '0%' then '+61' || substr(digits, 2)
        end as n) z
    where n is not null
  ), inserted as (
    insert into public.business_contacts (owner_id, business_id, kind, value, source, source_url)
    select distinct on (business_id, kind, value) owner_id, business_id, kind, left(value, 2048), source, source_url
    from found where length(value) >= 3
    order by business_id, kind, value, source
    on conflict (owner_id, business_id, kind, value) do nothing
    returning 1
  )
  select count(*) into contacts_added from inserted;

  -- The overnight check result, for saved leads still unchecked and never reviewed by you.
  with verdicts as (
    select s.business_id, s.owner_id, s.web_url, s.web_checked_at, s.web_reason, s.web_improvements,
      case s.prospect_status when 'has_website' then 'owned' when 'likely_prospect' then 'no_website_found'
        when 'social_only' then 'third_party_only' when 'broken_website' then 'unreachable' when 'needs_review' then 'ambiguous'
        when 'website_upgrade' then 'upgrade' end as verdict
    from repair_source s
    where s.website_verdict = 'unchecked'
      and not exists (select 1 from public.verification_checks v where v.business_id = s.business_id and v.kind = 'manual')
  ), updated as (
    update public.businesses b set website_verdict = v.verdict, verified_website = v.web_url, verified_at = coalesce(v.web_checked_at, now())
    from verdicts v where b.id = v.business_id and v.verdict is not null and b.website_verdict = 'unchecked'
    returning b.id
  ), checks as (
    insert into public.verification_checks (owner_id, business_id, kind, method, url, verdict, reasoning, signals)
    select v.owner_id, v.business_id, 'website', 'bulk_check', v.web_url, v.verdict,
      left('Overnight check ' || coalesce(to_char(v.web_checked_at, 'YYYY-MM-DD'), '') || ': ' || coalesce(v.web_reason, 'no website found'), 2000),
      case when coalesce(cardinality(v.web_improvements), 0) > 0 then jsonb_build_object('improvements', to_jsonb(v.web_improvements)) else '{}'::jsonb end
    from verdicts v join updated u on u.id = v.business_id
    returning 1
  )
  select count(*) into verdicts_set from checks;

  -- What the map records about the business (cuisine, precise kind, takeaway...), for specific emails.
  update public.businesses b set details = s.details from repair_source s
    where b.id = s.business_id and s.details is not null and b.details is distinct from s.details;

  return jsonb_build_object('contacts_added', contacts_added, 'verdicts_set', verdicts_set);
end;
$function$;

-- The draft step hands each lead's details to the writer (a new column, so the function is recreated).
drop function if exists public.scheduler_draft_candidates(text, integer);
CREATE FUNCTION public.scheduler_draft_candidates(scheduler_key text, how_many integer)
 RETURNS TABLE(business_id uuid, name text, city text, category text, verdict text, verified_website text, website text, verified_at timestamp with time zone, email text, improvements text[], sender_name text, sender_business text, offer text, details jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  owner uuid := public.scheduler_become(scheduler_key);
  settings public.owner_settings;
  lead public.businesses;
  address text;
  reason text;
  found_list text[];
  official text;
  given integer := 0;
begin
  select * into settings from public.owner_settings where owner_id = owner;
  if not coalesce(settings.autopilot, false) then return; end if;
  -- Self-repair: a lead saved by Autopilot or by you that was never queued for deep research is queued now
  -- (it cannot be drafted before it is researched).
  update public.businesses set research_requested_at = now()
    where owner_id = owner and stage = 'prospect' and review_status in ('new', 'qualified') and research_at is null
      and research_requested_at is null and discovered_at < now() - interval '20 minutes';
  for lead in select b.* from public.businesses b
    where b.owner_id = owner and b.stage = 'prospect' and b.review_status = 'qualified' and b.research_at is not null
      and b.website_verdict <> 'owned' and (b.autopilot_skipped_at is null or b.autopilot_skipped_at < b.research_at)
      and not exists (select 1 from public.messages m where m.owner_id = owner and m.business_id = b.id
        and m.status in ('draft', 'approved', 'sending', 'sent'))
    order by b.research_at, b.id limit greatest(how_many, 0) * 3
  loop
    exit when given >= how_many;
    reason := null; official := null; found_list := null;
    select c.value into address from public.business_contacts c
      where c.owner_id = owner and c.business_id = lead.id and c.kind = 'email' and c.status in ('confirmed', 'corroborated', 'source_listed')
      order by array_position(array['confirmed', 'corroborated', 'source_listed'], c.status), c.observed_at limit 1;
    if address is null and lower(trim(coalesce(lead.email, ''))) ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
       and not exists (select 1 from public.business_contacts c where c.owner_id = owner and c.business_id = lead.id and c.kind = 'email') then
      address := lower(trim(lead.email));
      insert into public.business_contacts (owner_id, business_id, kind, value, source) values (owner, lead.id, 'email', address, 'listing')
        on conflict do nothing;
    end if;
    if address is null then reason := 'no email address';
    elsif exists (select 1 from public.suppressions s where s.owner_id = owner and s.email = lower(address)) then reason := 'address on the suppression list';
    else
      reason := public.outreach_conflict(lead.id, address, null, 'draft');
      if reason is null then
        select v.verdict into official from public.verification_checks v
          where v.owner_id = owner and v.business_id = lead.id and v.kind = 'manual'
            and v.verdict in ('official_website', 'not_official', 'social_or_directory', 'no_official_found')
          order by v.checked_at desc limit 1;
        if official is null then
          select v.verdict into official from public.verification_checks v
            where v.owner_id = owner and v.business_id = lead.id and v.method = 'deep_research'
              and v.verdict in ('official_website', 'not_official', 'social_or_directory', 'no_official_found')
            order by v.checked_at desc limit 1;
        end if;
        if official = 'official_website' then reason := 'has an official website'; end if;
      end if;
      if reason is null and lead.website_verdict = 'upgrade' then
        select array(select jsonb_array_elements_text(v.signals->'improvements') limit 5) into found_list from public.verification_checks v
          where v.owner_id = owner and v.business_id = lead.id and v.verdict = 'upgrade' order by v.checked_at desc limit 1;
        if coalesce(cardinality(found_list), 0) = 0 then reason := 'no specific improvement is recorded for this website-upgrade lead'; end if;
      end if;
    end if;
    if reason is not null then
      update public.businesses set autopilot_skipped_at = now(), autopilot_skip_reason = left(reason, 200) where id = lead.id;
      continue;
    end if;
    given := given + 1;
    business_id := lead.id; name := lead.name; city := lead.city; category := lead.category; verdict := lead.website_verdict;
    verified_website := lead.verified_website; website := lead.website; verified_at := lead.verified_at; email := address;
    improvements := found_list; sender_name := settings.sender_name; sender_business := settings.business_name; offer := settings.offer;
    details := lead.details;
    return next;
  end loop;
end;
$function$;
revoke all on function public.scheduler_draft_candidates(text, integer) from public;
grant execute on function public.scheduler_draft_candidates(text, integer) to anon, authenticated;
