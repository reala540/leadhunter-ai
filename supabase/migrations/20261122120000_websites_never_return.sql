-- A business found to have a website never comes back: the memory of it is kept for good (it was 180 days), and
-- every re-import leaves it out. Website-upgrade businesses (a basic free-builder site with improvements to pitch)
-- are still kept, as before.

create or replace function public.prune_place_checks() returns void
language sql set search_path = '' as $$
  delete from public.place_checks c
  where not exists (select 1 from public.places p where p.identity = c.identity)
    and (c.web_status is null or c.web_status not in ('owned', 'exists'))
    and c.research_status is distinct from 'website';
  update public.place_checks c set web_signals = null, web_reason = null
  where web_signals is not null and not exists (select 1 from public.places p where p.identity = c.identity);
$$;
revoke all on function public.prune_place_checks() from public, anon, authenticated;

create or replace function public.activate_dataset(target uuid, min_ratio numeric default 0.5) returns integer
language plpgsql set search_path = '' as $$
declare
  loaded public.datasets;
  previous public.datasets;
  total integer;
begin
  select * into loaded from public.datasets where id = target for update;
  if not found or loaded.status <> 'loading' then raise exception 'Dataset is not loading'; end if;
  -- Businesses known to have a website (from any check, at any time) are never loaded again.
  delete from public.places p using public.place_checks c
    where p.dataset_id = target and c.identity = p.identity
      and (c.web_status in ('owned', 'exists') or c.research_status = 'website')
      and not (c.web_status = 'owned' and c.research_status is distinct from 'website'
               and coalesce(cardinality(c.web_improvements), 0) > 0
               and coalesce(c.web_url ~* '^https?://[^/]+\.(square\.site|wordpress\.com|weebly\.com|wixsite\.com|jimdosite\.com|webflow\.io)(/|$)', false));
  update public.places p set web_status = c.web_status, web_url = c.web_url, web_reason = c.web_reason, web_checked_at = c.web_checked_at,
      web_attempts = c.web_attempts, web_improvements = c.web_improvements,
      research_status = c.research_status, research_url = c.research_url, research_note = c.research_note, research_at = c.research_at
    from public.place_checks c where p.dataset_id = target and c.identity = p.identity;
  select count(*) into total from public.places where dataset_id = target;
  if total = 0 then raise exception 'Refusing to activate an empty dataset'; end if;
  select * into previous from public.datasets where source = loaded.source and region = loaded.region and status = 'active' for update;
  if found and coalesce(loaded.source_records, total) < coalesce(previous.source_records, previous.record_count) * min_ratio then
    raise exception 'Refusing to activate: % source records is less than % of the previous % records',
      coalesce(loaded.source_records, total), min_ratio, coalesce(previous.source_records, previous.record_count);
  end if;
  if found then
    update public.datasets set status = 'superseded' where id = previous.id;
    delete from public.places where dataset_id = previous.id;
  end if;
  update public.datasets set status = 'active', record_count = total, finished_at = now(), error = null where id = target;
  perform public.prune_place_checks();
  perform public.refresh_place_search();
  return total;
end;
$$;
