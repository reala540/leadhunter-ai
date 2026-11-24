-- When the inbox was last checked for "Unsubscribe" replies. While sending, the app checks at most every 10 minutes
-- (and at the start of a run when the last check is older than that), instead of before every single email.
alter table public.owner_settings add column unsubscribes_checked_at timestamptz;
