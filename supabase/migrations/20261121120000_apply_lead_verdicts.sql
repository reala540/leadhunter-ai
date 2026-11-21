-- Saving businesses as leads applies the overnight check result to every saved lead in ONE request (it was one
-- request per lead, which ran past Cloudflare's 50-requests-per-page limit when saving 50 at once).
create function public.apply_lead_verdicts(changes jsonb) returns integer
language sql set search_path = '' as $$
  with change as (
    select * from jsonb_to_recordset(changes) as x(id uuid, verdict text, url text, checked_at timestamptz, closed boolean)
  ), updated as (
    update public.businesses b set
      website_verdict = case when b.website_verdict = 'unchecked' and c.verdict is not null then c.verdict else b.website_verdict end,
      verified_website = case when b.website_verdict = 'unchecked' and c.verdict is not null then c.url else b.verified_website end,
      verified_at = case when b.website_verdict = 'unchecked' and c.verdict is not null then coalesce(c.checked_at, now()) else b.verified_at end,
      review_status = case when coalesce(c.closed, false) and b.review_status = 'new' then 'poor_fit' else b.review_status end,
      notes = case when coalesce(c.closed, false) and b.review_status = 'new'
                   then 'Overture Maps reports this business as permanently closed.' else b.notes end
    from change c where b.id = c.id
    returning 1
  )
  select count(*)::integer from updated;
$$;
revoke all on function public.apply_lead_verdicts(jsonb) from public, anon;
grant execute on function public.apply_lead_verdicts(jsonb) to authenticated;
