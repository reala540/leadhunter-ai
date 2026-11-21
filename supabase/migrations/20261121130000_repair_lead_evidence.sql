-- Safety net: fills in what a saved lead should have received from the stored business data when it was saved
-- (emails, phones, social pages, the overnight check result), in case saving was cut short. Adds only what is
-- missing; never changes contacts, verdicts or reviews you set yourself. Run after each save, nightly, and on demand.
create or replace function public.repair_lead_evidence() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  contacts_added integer;
  verdicts_set integer;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Not allowed'; end if;

  -- The best stored copy of each saved lead's business.
  create temporary table repair_source on commit drop as
    select distinct on (b.id) b.id as business_id, b.owner_id, b.website_verdict, p.*
    from public.businesses b
    join public.places p on p.identity = b.identity
    join public.datasets d on d.id = p.dataset_id and d.status = 'active'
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

  return jsonb_build_object('contacts_added', contacts_added, 'verdicts_set', verdicts_set);
end;
$$;
revoke all on function public.repair_lead_evidence() from public, anon;
grant execute on function public.repair_lead_evidence() to authenticated;
