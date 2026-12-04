-- Switches on "Send automatically" for the existing account (the owner asked for every approved email to be sent up to
-- the daily limit). New installs have no settings yet when this runs, so for them it stays off until switched on in Settings.
update public.owner_settings set auto_send = true;
