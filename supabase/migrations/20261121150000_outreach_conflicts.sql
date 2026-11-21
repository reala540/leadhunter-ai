-- One check, used when drafting, when approving and at the moment of sending: has this person or company already been
-- emailed (or is an email to them already queued)? Returns the reason, or null when it is fine to go ahead.
--   1. the same email address
--   2. the same business (lead), at any address
--   3. the same company domain (info@shop.com and owner@shop.com), except free email providers shared by many people
--   4. a business with the same name in the same city (one shop saved twice from two listings)
-- stage: 'draft' (an existing draft, queued or sent email counts), 'approve' (queued or sent), 'send' (being sent or sent).
create function public.outreach_conflict(target_business uuid, target_email text, ignore_message uuid default null,
                                         stage text default 'approve') returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  current_owner uuid := (select owner_id from public.businesses where id = target_business);
  email text := lower(trim(target_email));
  domain text := split_part(lower(trim(target_email)), '@', 2);
  statuses text[] := case stage when 'draft' then array['draft', 'approved', 'sending', 'sent']
                                when 'send' then array['sending', 'sent'] else array['approved', 'sending', 'sent'] end;
  hit record;
  free_mail text[] := array['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'rocketmail.com', 'hotmail.com',
    'hotmail.co.uk', 'outlook.com', 'live.com', 'live.co.uk', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'protonmail.com',
    'proton.me', 'gmx.com', 'gmx.net', 'mail.com', 'zoho.com', 'btinternet.com', 'sky.com', 'talktalk.net', 'virginmedia.com',
    'ntlworld.com', 'bigpond.com', 'bigpond.net.au', 'optusnet.com.au', 'shaw.ca', 'rogers.com', 'sympatico.ca', 'comcast.net', 'att.net',
    'sbcglobal.net', 'verizon.net', 'cox.net', 'charter.net', 'earthlink.net', 'bellsouth.net', 'yandex.com', 'qq.com'];
  label text := case stage when 'draft' then 'already has an email from you' when 'send' then 'was already emailed'
                           else 'was already emailed (or is queued)' end;
begin
  if auth.uid() is not null and not public.is_admin() then raise exception 'Not allowed'; end if;
  if current_owner is null then return null; end if;

  select m.to_email, m.status into hit from public.messages m
    where m.owner_id = current_owner and m.id is distinct from ignore_message and lower(m.to_email) = email and m.status = any(statuses)
    order by m.status = 'sent' desc limit 1;
  if found then return format('%s %s (%s)', email, label, hit.status); end if;

  select m.to_email, m.status into hit from public.messages m
    where m.owner_id = current_owner and m.id is distinct from ignore_message and m.business_id = target_business and m.status = any(statuses)
    limit 1;
  if found then return format('this business %s at %s (%s)', label, hit.to_email, hit.status); end if;

  if domain <> '' and not (domain = any(free_mail)) then
    select m.to_email, m.status into hit from public.messages m
      where m.owner_id = current_owner and m.id is distinct from ignore_message and split_part(lower(m.to_email), '@', 2) = domain
        and m.status = any(statuses) limit 1;
    if found then return format('the same company (%s) %s at %s (%s)', domain, label, hit.to_email, hit.status); end if;
  end if;

  select other.name, m.to_email, m.status into hit from public.businesses this
    join public.businesses other on other.owner_id = this.owner_id and other.id <> this.id
      and lower(other.city) = lower(this.city)
      and regexp_replace(lower(other.name), '[^a-z0-9]', '', 'g') = regexp_replace(lower(this.name), '[^a-z0-9]', '', 'g')
    join public.messages m on m.business_id = other.id and m.id is distinct from ignore_message and m.status = any(statuses)
    where this.id = target_business limit 1;
  if found then return format('a business with the same name in the same city (%s) %s at %s (%s)', hit.name, label, hit.to_email, hit.status); end if;

  return null;
end;
$$;
revoke all on function public.outreach_conflict(uuid, text, uuid, text) from public, anon;
grant execute on function public.outreach_conflict(uuid, text, uuid, text) to authenticated;

-- The final check at the moment of sending, inside the same locked step that marks the email as being sent.
create or replace function public.claim_message(message_id uuid)
returns table (to_email text, subject text, body text, unsubscribe_token uuid)
language plpgsql security definer set search_path = '' as $$
declare
  current_owner uuid := auth.uid();
  msg public.messages;
  sent_today integer;
  sending_limit integer;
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
  -- Never a second email to the same person or company.
  select public.outreach_conflict(msg.business_id, msg.to_email, msg.id, 'send') into conflict;
  if conflict is not null then raise exception 'Not sent: %', conflict; end if;
  select coalesce((select os.daily_limit from public.owner_settings os where os.owner_id = current_owner), 20) into sending_limit;
  select count(*) into sent_today from public.messages m where m.owner_id = current_owner
    and m.status in ('sending','sent') and coalesce(m.sent_at, now()) > now() - interval '24 hours';
  if sent_today >= sending_limit then raise exception 'Daily sending limit reached'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'sending' where m.id = msg.id;
  return query select msg.to_email, msg.subject, msg.body, msg.unsubscribe_token;
end;
$$;
