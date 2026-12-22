-- Replies are counted however they arrive (Dec 22 check: 8 unsubscribe replies, only 1 counted as a reply).
-- 1. An unsubscribe noticed by the inbox search blocked the address but did not record the reply; the conversation
--    check then skipped the blocked address, so the reply was never counted. Every unsubscribe now records the reply,
--    and the 7 missing ones are recorded (dated when they unsubscribed).
-- 2. scheduler_messages_for: the job reads the inbox of the last 3 days and matches each email to the email you sent,
--    by conversation and by the address you wrote to, so a reply is noticed within one run wherever it lands.

-- Records a reply the same way record_reply does (reply time, the lead's history, stage Replied), for the job.
create or replace function public.mark_replied(target_message uuid, at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare target uuid; who uuid;
begin
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set replied_at = coalesce(at, now())
    where m.id = target_message and m.status = 'sent' and m.replied_at is null
    returning m.business_id, m.owner_id into target, who;
  if target is null then return false; end if;
  insert into public.lead_events (owner_id, business_id, kind, detail)
    values (who, target, 'reply', jsonb_build_object('message', target_message));
  update public.businesses set stage = 'replied' where owner_id = who and id = target and stage in ('prospect', 'contacted');
  return true;
end;
$$;
revoke all on function public.mark_replied(uuid, timestamptz) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.scheduler_stop_emailing(scheduler_key text, address text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  owner uuid := public.scheduler_owner(scheduler_key);
  addr text := lower(trim(address));
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  if not exists (select 1 from public.messages where owner_id = owner and lower(to_email) = addr and status in ('sending', 'sent')) then return false; end if;
  -- An unsubscribe request is a reply too, however it was noticed (the inbox search or the conversation itself).
  perform public.mark_replied(m.id, now()) from public.messages m
    where m.owner_id = owner and lower(m.to_email) = addr and m.status = 'sent' and m.sequence_step = 0
      and not exists (select 1 from public.messages r where r.owner_id = owner and lower(r.to_email) = addr and r.replied_at is not null)
    order by m.sent_at desc limit 1;
  if exists (select 1 from public.suppressions where owner_id = owner and email = addr) then return false; end if;
  insert into public.suppressions (owner_id, email, reason) values (owner, addr, 'unsubscribed') on conflict do nothing;
  update public.businesses set review_status = 'do_not_contact'
    where owner_id = owner and id in (select business_id from public.messages where owner_id = owner and lower(to_email) = addr);
  update public.messages set status = 'cancelled' where owner_id = owner and lower(to_email) = addr and status in ('draft', 'approved');
  return true;
end;
$function$;

-- Your sent first emails that inbox emails answer: by conversation, or from the address you wrote to.
create or replace function public.scheduler_messages_for(scheduler_key text, thread_ids text[], addresses text[])
returns table (id uuid, to_email text, gmail_thread_id text, business_name text)
language plpgsql security definer set search_path = '' as $$
declare owner uuid := public.scheduler_owner(scheduler_key);
begin
  if owner is null then raise exception 'Unknown scheduler key' using errcode = '42501'; end if;
  return query
    select m.id, m.to_email, m.gmail_thread_id, b.name from public.messages m join public.businesses b on b.id = m.business_id
     where m.owner_id = owner and m.status = 'sent' and m.sequence_step = 0 and m.replied_at is null
       and (m.gmail_thread_id = any(coalesce(thread_ids, '{}')) or lower(m.to_email) = any(coalesce(addresses, '{}')));
end;
$$;
revoke all on function public.scheduler_messages_for(text, text[], text[]) from public;
grant execute on function public.scheduler_messages_for(text, text[], text[]) to anon, authenticated;

-- The unsubscribes whose reply was never recorded: recorded now, dated when they unsubscribed.
select public.mark_replied(m.id, s.created_at)
  from public.suppressions s
  cross join lateral (select m.id from public.messages m where m.owner_id = s.owner_id and lower(m.to_email) = s.email and m.status = 'sent'
                        and m.sequence_step = 0 order by m.sent_at desc limit 1) m
 where s.reason = 'unsubscribed'
   and not exists (select 1 from public.messages r where r.owner_id = s.owner_id and lower(r.to_email) = s.email and r.replied_at is not null);
