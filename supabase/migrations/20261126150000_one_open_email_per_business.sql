-- One open first email per business, guaranteed by the database. Two drafting tasks working on the same business at
-- the same moment could each see "no email yet" and both save a draft (4 businesses got a second draft on Nov 26).

-- Keep the copy that is furthest along (being sent, approved, then the oldest draft); cancel the extra drafts.
with ranked as (
  select id, status, row_number() over (partition by business_id
    order by case status when 'sending' then 0 when 'approved' then 1 else 2 end, created_at) as place
  from public.messages
  where sequence_step = 0 and status in ('draft', 'approved', 'sending')
)
update public.messages m set status = 'cancelled'
from ranked r where m.id = r.id and r.place > 1 and r.status = 'draft';

create unique index messages_one_open_first_email on public.messages (business_id)
  where sequence_step = 0 and status in ('draft', 'approved', 'sending');
