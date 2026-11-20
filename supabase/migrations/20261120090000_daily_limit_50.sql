-- Bulk sending: 50 emails a day by default (still adjustable in Settings, 1–200).
alter table public.owner_settings alter column daily_limit set default 50;
update public.owner_settings set daily_limit = 50;
