-- Gmail sometimes asks the sender to slow down (HTTP 403 rateLimitExceeded / 429). Such an email was not sent and
-- must not be marked failed: it goes back to the queue (approved) and is sent again a minute later. Emails that did
-- fail can be put back in the queue too. Neither is possible for an email Gmail accepted.

-- The send workflow (and only it) may put an unsent email back in the queue: sending → approved when Gmail asks to
-- wait, failed → approved when you retry. Everything else is unchanged from the original rules.
create or replace function public.guard_message() returns trigger
language plpgsql set search_path = '' as $$
declare internal boolean := coalesce(current_setting('leadhunter.send', true), '') = 'on';
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then raise exception 'Messages start as drafts'; end if;
    return new;
  end if;
  if old.status = 'sent' and not internal then raise exception 'Sent messages are immutable'; end if;
  if old.status = 'sending' and not internal then raise exception 'Sent messages are immutable'; end if;
  if old.status = 'sent' and new.status is distinct from old.status then raise exception 'Sent messages are immutable'; end if;
  if old.status = 'approved' and (new.subject, new.body, new.to_email) is distinct from (old.subject, old.body, old.to_email) then
    raise exception 'Approved messages cannot be edited; cancel and redraft instead';
  end if;
  if new.status in ('sending','sent','failed') and new.status is distinct from old.status and not internal then
    raise exception 'Only the send workflow can change delivery status';
  end if;
  if new.status = 'approved' and old.status <> 'approved' then
    if old.status = 'draft' then
      new.approved_at := now();
    elsif not (internal and old.status in ('sending', 'failed') and old.gmail_message_id is null) then
      raise exception 'Only drafts can be approved';
    end if;
  end if;
  if new.status = 'draft' and old.status <> 'draft' then raise exception 'Messages cannot return to draft'; end if;
  return new;
end;
$$;

-- An email being sent goes back to the queue (Gmail asked to wait).
create function public.release_message(message_id uuid, failure text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages set status = 'approved', error = left(failure, 500)
    where id = message_id and owner_id = auth.uid() and status = 'sending' and gmail_message_id is null;
end;
$$;

-- Failed emails (never accepted by Gmail) go back to the queue, ready to send. Returns how many.
create function public.retry_failed_messages(ids uuid[] default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  retried integer;
begin
  if auth.uid() is null or not public.is_admin() then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform set_config('leadhunter.send', 'on', true);
  update public.messages m set status = 'approved', error = null
    where m.owner_id = auth.uid() and m.status = 'failed' and m.gmail_message_id is null and (ids is null or m.id = any(ids))
      -- never a second email to an address that already received one, or that unsubscribed
      and not exists (select 1 from public.messages other where other.owner_id = m.owner_id and other.id <> m.id
                      and lower(other.to_email) = lower(m.to_email) and other.status in ('approved', 'sending', 'sent'))
      and not exists (select 1 from public.suppressions s where s.owner_id = m.owner_id and lower(s.email) = lower(m.to_email))
      -- two failed emails to one address: only the first goes back
      and m.id = (select first.id from public.messages first where first.owner_id = m.owner_id and first.status = 'failed'
                  and lower(first.to_email) = lower(m.to_email) order by first.created_at, first.id limit 1);
  get diagnostics retried = row_count;
  return retried;
end;
$$;

revoke all on function public.release_message(uuid, text), public.retry_failed_messages(uuid[]) from public, anon;
grant execute on function public.release_message(uuid, text), public.retry_failed_messages(uuid[]) to authenticated;
