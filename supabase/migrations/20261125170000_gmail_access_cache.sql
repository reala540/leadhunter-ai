-- The short-lived Gmail access pass (valid about an hour), kept encrypted with its expiry so the app reuses it instead
-- of asking Google for a new one before every email. Asking hundreds of times a day made Google refuse or slow down,
-- which the app wrongly reported as "Gmail authorization expired". Cleared whenever Gmail is connected or disconnected.
alter table public.owner_settings
  add column gmail_access_token text,
  add column gmail_access_expires_at timestamptz;
