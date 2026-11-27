-- Saving businesses from several regions at once: one request for all of them. Before, the app sent one request per
-- region (plus one to read its result); Cloudflare's free plan allows about 50 per page action, so 500 businesses from
-- 23 regions stopped half way ("Could not save the selected businesses").
create function public.import_stored_groups(groups jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  item jsonb;
  job uuid;
  results jsonb := '[]'::jsonb;
begin
  if groups is null or jsonb_typeof(groups) <> 'array' or jsonb_array_length(groups) > 100 then raise exception 'Invalid import'; end if;
  for item in select value from jsonb_array_elements(groups) loop
    job := public.import_stored_businesses(item->'records', (item->>'total_scanned')::integer, (item->>'invalid_rows')::integer,
      (item->>'excluded_rows')::integer, item->>'source_license', item->>'provider_name');
    results := results || jsonb_build_array((select jsonb_build_object('job', id, 'imported', imported, 'deduplicated', deduplicated)
      from public.discovery_jobs where id = job));
  end loop;
  return results;
end;
$$;
revoke all on function public.import_stored_groups(jsonb) from public, anon;
grant execute on function public.import_stored_groups(jsonb) to authenticated;
