-- Draft regeneration can switch between AI and the template fallback.
grant update (generated_by) on public.messages to authenticated;

create function public.guard_draft_generator() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (old.status <> 'draft' or new.status <> 'draft')
    and new.generated_by is distinct from old.generated_by then
    raise exception 'Only drafts can change generation source';
  end if;
  return new;
end;
$$;

create trigger messages_guard_draft_generator
  before update of generated_by on public.messages
  for each row execute function public.guard_draft_generator();

revoke all on function public.guard_draft_generator() from public, anon, authenticated;
