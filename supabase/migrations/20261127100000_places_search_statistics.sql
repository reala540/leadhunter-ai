-- Find businesses shows the database's quick estimate for large result sets (an exact count of ~57,000 matches timed
-- out on the free database). These statistics teach it how country, email and prospect status go together, so the
-- estimate is close (56,809 estimated vs 57,163 real for "United States, with an email").
create statistics if not exists public.places_search_stats (dependencies, mcv) on country, has_email, prospect_status from public.places;
create statistics if not exists public.places_area_stats (dependencies, mcv) on country, subdivision_code, has_email from public.places;
analyze public.places;
