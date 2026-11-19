-- places_dataset duplicates the leading column of the (dataset_id, source, source_id) unique index.
drop index if exists public.places_dataset;
-- Website-check details are kept only where a person may need to look.
update public.place_checks set web_signals = null where web_signals is not null and coalesce(web_status, '') not in ('ambiguous', 'broken');
