-- "Start afresh": the daily sending count can be restarted from a moment you choose. Sent emails keep their real
-- dates (they are your record); only emails sent after count_sends_from count towards today's limit.
alter table public.owner_settings add column count_sends_from timestamptz;

create or replace function public.claim_message(message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid)
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  msg public.messages;
  sent_today integer;
  sending_limit integer;
  counted_from timestamptz;
  conflict text;
begin
  if current_owner is null or not public.is_admin() then
    raise exception 'Administrator required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('send:' || current_owner::text, 0));
  select * into msg from public.messages m where m.id = message_id and m.owner_id = current_owner for update;
  if not found then raise exception 'Message not found'; end if;
  if msg.status <> 'approved' or msg.approved_at is null then raise exception 'Message is not approved'; end if;
  if exists(select 1 from public.suppressions s where s.owner_id = current_owner and s.email = msg.to_email) then
    raise exception 'Recipient is suppressed';
  end if;
  if exists(select 1 from public.businesses b where b.owner_id = current_owner and b.id = msg.business_id
      and b.review_status in ('do_not_contact','poor_fit')) then
    raise exception 'Business is excluded from outreach';
  end if;
  select public.outreach_conflict(msg.business_id, msg.to_email, msg.id, 'send') into conflict;
  if conflict is not null then raise exception 'Not sent: %', conflict; end if;
  select coalesce(os.daily_limit, 20), greatest(now() - interval '24 hours', coalesce(os.count_sends_from, '-infinity'))
    into sending_limit, counted_from from public.owner_settings os where os.owner_id = current_owner;
  sending_limit := coalesce(sending_limit, 20);
  counted_from := coalesce(counted_from, now() - interval '24 hours');
  select count(*) into sent_today from public.messages m where m.owner_id = current_owner
    and m.status in ('sending','sent') and coalesce(m.sent_at, now()) > counted_from;
  if sent_today >= sending_limit then raise exception 'Daily sending limit reached'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending' where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token;
end;
$$;
