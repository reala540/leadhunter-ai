# Service setup

## Supabase

1. Use an existing Supabase project or create one on the free plan. In the SQL editor apply `supabase/migrations/202611180001_core.sql` once to the target database, or apply it with the Supabase CLI's migration workflow.
2. In Authentication, disable public sign-ups and create the administrator with email and password. Copy the user UUID. Using the SQL editor, insert the UUID with `insert into public.profiles (id) values ('YOUR_ADMIN_UUID');`.
3. Copy `.env.example` to `.env.local` for local development, or set the variables through environment settings. Set `NEXT_PUBLIC_SUPABASE_URL` to the project URL, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to its `sb_publishable_` key, and `LEADHUNTER_ADMIN_ID` to the user UUID. The publishable key uses RLS. A service-role key is unnecessary.
4. Restart the app. Sign in, import a permitted file and verify the lead and evidence counts. If the cloud environment restricts egress, allow the exact Supabase project hostname.

## Gmail OAuth and Telegram

Configuration belongs to the outreach and notifications phases. The current app uses no Gmail OAuth credentials, Telegram bot token or Cloudflare account. Outreach and Telegram delivery are deferred. Required prerequisites for later rollout include consent and eligibility rules, approval, suppression and quota controls.
