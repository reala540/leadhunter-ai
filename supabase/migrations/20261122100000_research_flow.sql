-- My leads follows the research flow: deep research → (automatic sorting) → draft → approve → send.
-- The lead list now knows when each lead was deep-researched, whether an email to it is already drafted or queued,
-- and how else it can be reached, so the page can show what is left to do.

drop view public.lead_list;
create view public.lead_list with (security_invoker = true) as
  select b.*,
    (b.email is not null or exists (select 1 from public.business_contacts c
      where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'email' and c.status <> 'rejected')) as has_email,
    case
      when b.email is not null or exists (select 1 from public.business_contacts c
        where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'email' and c.status <> 'rejected') then 0
      when b.phone is not null or exists (select 1 from public.business_contacts c
        where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'phone' and c.status <> 'rejected') then 1
      when b.website_status = 'third_party_only' or exists (select 1 from public.business_contacts c
        where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'social' and c.status <> 'rejected') then 2
      else 3
    end as contact_rank,
    case b.website_verdict
      when 'no_website_found' then 0 when 'third_party_only' then 1 when 'unreachable' then 2 when 'parked' then 2
      when 'ambiguous' then 3 when 'unchecked' then 4 else 5
    end as prospect_rank,
    (b.phone is not null or exists (select 1 from public.business_contacts c
      where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'phone' and c.status <> 'rejected')) as has_phone,
    (b.website_status = 'third_party_only' or exists (select 1 from public.business_contacts c
      where c.owner_id = b.owner_id and c.business_id = b.id and c.kind = 'social' and c.status <> 'rejected')) as has_social,
    exists (select 1 from public.messages m where m.owner_id = b.owner_id and m.business_id = b.id
      and m.status in ('draft', 'approved', 'sending', 'sent')) as has_message
  from public.businesses b;
revoke all on public.lead_list from anon, authenticated;
grant select on public.lead_list to authenticated;

-- Saving businesses as leads also brings over their deep-research result: researched with no website found means
-- qualified (ready to draft).
create or replace function public.apply_lead_verdicts(changes jsonb) returns integer
language sql set search_path = '' as $$
  with change as (
    select * from jsonb_to_recordset(changes) as x(id uuid, verdict text, url text, checked_at timestamptz, closed boolean,
                                                    research_at timestamptz, research_status text)
  ), updated as (
    update public.businesses b set
      website_verdict = case when b.website_verdict = 'unchecked' and c.verdict is not null then c.verdict else b.website_verdict end,
      verified_website = case when b.website_verdict = 'unchecked' and c.verdict is not null then c.url else b.verified_website end,
      verified_at = case when b.website_verdict = 'unchecked' and c.verdict is not null then coalesce(c.checked_at, now()) else b.verified_at end,
      research_at = coalesce(b.research_at, c.research_at),
      review_status = case when coalesce(c.closed, false) and b.review_status = 'new' then 'poor_fit'
                           when c.research_status = 'none' and b.review_status in ('new', 'reviewing') then 'qualified'
                           else b.review_status end,
      notes = case when coalesce(c.closed, false) and b.review_status = 'new'
                   then 'Overture Maps reports this business as permanently closed.' else b.notes end
    from change c where b.id = c.id
    returning 1
  )
  select count(*)::integer from updated;
$$;
