-- Sort by how a business can be reached (email first, then phone, then social profile) and by how strong
-- a prospect it is, on both the stored catalogue and saved leads.

create or replace view public.active_places with (security_invoker = true) as
  select v.*,
    (v.email is not null or coalesce(cardinality(v.overture_emails), 0) > 0) as has_email,
    case
      when v.email is not null or coalesce(cardinality(v.overture_emails), 0) > 0 then 0
      when v.phone is not null or coalesce(cardinality(v.overture_phones), 0) > 0 then 1
      when v.website_status = 'third_party_only' or coalesce(cardinality(v.overture_socials), 0) > 0 then 2
      else 3
    end as contact_rank,
    case v.prospect_status
      when 'likely_prospect' then 0 when 'social_only' then 1 when 'broken_website' then 2 when 'needs_review' then 3
      when 'unchecked' then 4 when 'listed_website' then 5 when 'has_website' then 6 else 7
    end as prospect_rank
  from (
    select p.*,
      c.overture_name, c.overture_match, c.overture_websites, c.overture_socials, c.overture_sources, c.overture_status,
      c.overture_checked_at, c.web_status, c.web_url, c.web_reason, c.web_checked_at,
      case
        when c.overture_status = 'permanently_closed' then 'closed'
        when c.web_status in ('owned', 'exists') then 'has_website'
        when c.web_status = 'broken' then 'broken_website'
        when c.web_status = 'ambiguous' then 'needs_review'
        when c.web_status = 'no_site_found' and (p.website_status = 'third_party_only' or coalesce(cardinality(c.overture_socials), 0) > 0) then 'social_only'
        when c.web_status = 'no_site_found' then 'likely_prospect'
        when coalesce(cardinality(c.overture_websites), 0) > 0 or p.website_status = 'website_candidate' then 'listed_website'
        else 'unchecked'
      end as prospect_status,
      c.overture_phones, c.overture_emails
    from public.places p
    join public.datasets d on d.id = p.dataset_id and d.status = 'active'
    left join public.place_checks c on c.identity = p.identity
  ) v;

-- Saved leads with their contact options, for the Leads list and its export.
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
    end as prospect_rank
  from public.businesses b;
revoke all on public.lead_list from anon, authenticated;
grant select on public.lead_list to authenticated;
create index business_contacts_lookup on public.business_contacts (owner_id, business_id, kind);
