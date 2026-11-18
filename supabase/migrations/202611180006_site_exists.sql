-- A listed website that responds but blocks automated checks still means the business has a website.
alter table public.place_checks drop constraint place_checks_web_status_check;
alter table public.place_checks add constraint place_checks_web_status_check
  check (web_status in ('owned', 'exists', 'broken', 'ambiguous', 'no_site_found'));

create or replace view public.active_places with (security_invoker = true) as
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
    end as prospect_status
  from public.places p
  join public.datasets d on d.id = p.dataset_id and d.status = 'active'
  left join public.place_checks c on c.identity = p.identity;
