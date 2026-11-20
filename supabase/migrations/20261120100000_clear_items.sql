-- Clearing leads, emails and deals you no longer need. Anything tied to an email that was sent (or is being
-- sent) is kept: its unsubscribe link must keep working and the record shows what was sent to whom.

create function public.clear_leads(ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  removed integer;
  kept integer;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  select count(*) into kept from public.businesses b
    where b.owner_id = current_owner and b.id = any(ids)
      and exists (select 1 from public.messages m where m.business_id = b.id and m.status in ('sending', 'sent'));
  delete from public.businesses b
    where b.owner_id = current_owner and b.id = any(ids)
      and not exists (select 1 from public.messages m where m.business_id = b.id and m.status in ('sending', 'sent'));
  get diagnostics removed = row_count;
  return jsonb_build_object('removed', removed, 'kept', kept);
end;
$$;

create function public.clear_messages(ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  removed integer;
  kept integer;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  select count(*) into kept from public.messages
    where owner_id = current_owner and id = any(ids) and status in ('sending', 'sent');
  delete from public.messages
    where owner_id = current_owner and id = any(ids) and status in ('draft', 'approved', 'cancelled', 'failed');
  get diagnostics removed = row_count;
  return jsonb_build_object('removed', removed, 'kept', kept);
end;
$$;

create function public.clear_deals(ids uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  removed integer;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  delete from public.deals where owner_id = auth.uid() and id = any(ids);
  get diagnostics removed = row_count;
  return jsonb_build_object('removed', removed, 'kept', 0);
end;
$$;

revoke all on function public.clear_leads(uuid[]), public.clear_messages(uuid[]), public.clear_deals(uuid[]) from public, anon;
grant execute on function public.clear_leads(uuid[]), public.clear_messages(uuid[]), public.clear_deals(uuid[]) to authenticated;
