# Service setup

## Supabase

1. Use an existing Supabase project or create one on the free plan. In the SQL editor apply `supabase/migrations/202611180001_core.sql` and then `supabase/migrations/202611180002_osm.sql` once to the target database, or apply it with the Supabase CLI's migration workflow.
2. In Authentication, disable public sign-ups and create the administrator with email and password. Copy the user UUID. Using the SQL editor, insert the UUID with `insert into public.profiles (id) values ('YOUR_ADMIN_UUID');`.
3. Copy `.env.example` to `.env.local` for local development, or set the variables through environment settings. Set `NEXT_PUBLIC_SUPABASE_URL` to the project URL, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to its `sb_publishable_` key, and `LEADHUNTER_ADMIN_ID` to the user UUID. The publishable key uses RLS. A service-role key is unnecessary.
4. Restart the app. Sign in, import a permitted file and verify the lead and evidence counts. If the cloud environment restricts egress, allow the exact Supabase project hostname.

## OpenStreetMap

Interactive discovery uses the public Overpass service and requires no API key. Allow `overpass-api.de` in environments that restrict egress. Choose a country and category and enter the exact administrative city name used by OpenStreetMap. Try CSV import when the provider is unavailable or the city boundary cannot be resolved.

## Gmail OAuth and Telegram

Configuration belongs to the outreach and notifications phases. The current app uses no Gmail OAuth credentials, Telegram bot token or Cloudflare account. Outreach and Telegram delivery are deferred. Required prerequisites for later rollout include consent and eligibility rules, approval, suppression and quota controls.
