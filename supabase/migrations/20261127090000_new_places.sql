-- "Only new businesses" on Find businesses: the stored businesses minus those you have already dealt with: saved to
-- My leads, ever emailed (the permanent contact history, by business or address) or unsubscribed/suppressed.
-- Like active_places, it lists the table's columns at creation time: recreate it when places gains a column.
create view public.new_places as
  select * from public.places p
  where (select public.is_admin())
    and not exists (select 1 from public.businesses b where b.owner_id = (select auth.uid()) and b.identity = p.identity)
    and not exists (select 1 from public.contact_history h where h.owner_id = (select auth.uid()) and h.business_identity = p.identity)
    and not exists (select 1 from public.contact_history h where p.email <> '' and h.owner_id = (select auth.uid()) and h.email = lower(trim(p.email)))
    and not exists (select 1 from public.suppressions s where p.email <> '' and s.owner_id = (select auth.uid()) and s.email = lower(trim(p.email)));
revoke all on public.new_places from public, anon;
grant select on public.new_places to authenticated;
