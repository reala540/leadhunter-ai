-- For the existing account (the owner asked for it): approve drafts automatically, and send approved follow-ups for
-- real ('live') instead of a dry run. New installs have no settings yet when this runs, so for them both stay off.
update public.owner_settings set auto_approve = true, followups_sending = 'live';
