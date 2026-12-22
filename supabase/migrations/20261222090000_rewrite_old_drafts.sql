-- One-off (Dec 22): first emails written before the improved draft writer (live Dec 19, 13:52 UTC) and approved
-- automatically, but not sent yet, are cancelled with a note, so Autopilot writes each lead a new draft with the new
-- writer; the new draft is approved and sent by the same automatic steps and checks. Approved emails cannot be edited
-- (cancel and redraft is the app's rule). Only automatic approvals are touched: none of them was edited by you.
-- An email already being sent ("sending") or sent is never touched.
update public.messages
   set status = 'cancelled',
       error = 'Rewritten: replaced by a new draft from the improved writer (Dec 22)'
 where sequence_step = 0
   and status = 'approved'
   and created_at < '2026-12-19 13:52:47+00'
   and eligibility->>'auto_approved' = 'true';
