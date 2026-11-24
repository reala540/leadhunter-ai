-- Daily sending limit: 50 by default, and any custom limit from 1 to 500 (Gmail allows a normal account about 500
-- recipients a day). Only the allowed range changes; the current limit and how it is counted stay as they are.
alter table public.owner_settings drop constraint owner_settings_daily_limit_check;
alter table public.owner_settings add constraint owner_settings_daily_limit_check check (daily_limit between 1 and 500);
