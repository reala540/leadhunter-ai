-- The Gmail connection's last known state, shown in Settings and on Emails: 'connected' (Google last handed out an
-- access pass at gmail_checked_at) or 'needs_reconnect' (Google said the connection was revoked or expired). A
-- temporary problem (network, Google busy) does not change it.
alter table public.owner_settings
  add column gmail_status text check (gmail_status in ('connected', 'needs_reconnect')),
  add column gmail_checked_at timestamptz;
-- Starting point: last confirmed working when the last email went out (that needed a working connection).
update public.owner_settings os set gmail_status = 'connected',
    gmail_checked_at = coalesce((select max(m.sent_at) from public.messages m where m.owner_id = os.owner_id and m.status = 'sent'), os.updated_at)
  where os.gmail_token is not null;
