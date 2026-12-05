"""Sending approved first emails in the database: an email stuck in "sending" no longer blocks the daily limit for good,
first emails carry a label and are settled from Gmail Sent, and the scheduled job sends them only when switched on and
only up to the daily limit."""
import datetime as dt
import hashlib
import json
import unittest

from test_followups_db import KEY, OWNER, Fixture, as_owner, connect


def register(conn):
    as_owner(conn)
    conn.execute("select public.scheduler_register(%s)", (hashlib.sha256(KEY.encode()).hexdigest(),))
    as_owner(conn, False)


def stuck(conn, message, claimed_at=None):
    """Puts a message in "sending" as if its result was never recorded (claimed_at None: from before this change)."""
    conn.execute("select set_config('leadhunter.send', 'on', false)")
    conn.execute("update public.messages set status = 'sending', claimed_at = %s where id = %s", (claimed_at, message))
    conn.execute("select set_config('leadhunter.send', '', false)")


class SendingTest(unittest.TestCase):
    def test_old_stuck_emails_no_longer_use_up_the_limit(self):
        with connect() as conn:
            fx = Fixture(conn)
            conn.execute("update public.owner_settings set daily_limit = 2 where owner_id = %s", (OWNER,))
            # Two first emails stuck in "sending" from before claim times were kept: they used to count as sent now, forever.
            for index in range(2):
                stuck(conn, fx.message(fx.business(f"Stuck {index}"), f"x@stuck{index}.example", status="approved"))
            waiting = fx.message(fx.business("Waiting"), "waiting@waiting.example", status="approved")
            as_owner(conn)
            self.assertEqual(conn.execute("select public.sends_counted(%s)", (OWNER,)).fetchone()[0], 0)
            to, label = conn.execute("select to_email, label from public.claim_message(%s)", (waiting,)).fetchone()
            self.assertEqual(to, "waiting@waiting.example")
            self.assertTrue(label.startswith("fe-"), "first emails carry the app's label")
            claimed = conn.execute("select status, claimed_at, app_label from public.messages where id = %s", (waiting,)).fetchone()
            self.assertEqual((claimed[0], claimed[2]), ("sending", label))
            self.assertIsNotNone(claimed[1])
            # One being sent now counts (from its claim), so the limit is still enforced.
            self.assertEqual(conn.execute("select public.sends_counted(%s)", (OWNER,)).fetchone()[0], 1)
            as_owner(conn, False)

    def test_limit_counts_sent_and_claimed_emails_of_the_last_24_hours(self):
        with connect() as conn:
            fx = Fixture(conn)
            conn.execute("update public.owner_settings set daily_limit = 2 where owner_id = %s", (OWNER,))
            now = dt.datetime.now(dt.timezone.utc)
            fx.message(fx.business("Sent recently"), "a@a.example", status="sent", sent_at=now - dt.timedelta(hours=1))
            fx.message(fx.business("Sent long ago"), "b@b.example", status="sent", sent_at=now - dt.timedelta(hours=30))
            stuck(conn, fx.message(fx.business("Claimed recently"), "c@c.example", status="approved"), now - dt.timedelta(minutes=30))
            waiting = fx.message(fx.business("Waiting"), "d@d.example", status="approved")
            as_owner(conn)
            self.assertEqual(conn.execute("select public.sends_counted(%s)", (OWNER,)).fetchone()[0], 2)
            with self.assertRaisesRegex(Exception, r"Daily sending limit reached \(2 of 2\)"):
                conn.execute("select * from public.claim_message(%s)", (waiting,))
            as_owner(conn, False)

    def test_stuck_first_emails_are_settled_from_gmail_sent(self):
        with connect() as conn:
            fx = Fixture(conn)
            now = dt.datetime.now(dt.timezone.utc)
            found = fx.message(fx.business("Found"), "found@found.example", status="approved")
            missing = fx.message(fx.business("Missing"), "missing@missing.example", status="approved")
            recent = fx.message(fx.business("Recent"), "recent@recent.example", status="approved")
            stuck(conn, found, None)
            stuck(conn, missing, now - dt.timedelta(minutes=20))
            stuck(conn, recent, now - dt.timedelta(minutes=5))
            as_owner(conn)
            listed = {row[0] for row in conn.execute("select message_id from public.stuck_first_emails()").fetchall()}
            self.assertEqual(listed, {found, missing, recent})
            settle = "select public.settle_stuck_first_email(%s, %s, %s)"
            self.assertEqual(conn.execute(settle, (found, "gm-1", "th-1")).fetchone()[0], "sent")
            self.assertEqual(conn.execute(settle, (recent, None, None)).fetchone()[0], "wait", "Gmail's search may not have it yet")
            self.assertEqual(conn.execute(settle, (missing, None, None)).fetchone()[0], "queued")
            rows = dict((row[0], row[1:]) for row in conn.execute(
                "select id, status, gmail_message_id, gmail_thread_id, claimed_at from public.messages where id = any(%s)", ([found, missing, recent],)).fetchall())
            self.assertEqual(rows[found][:3], ("sent", "gm-1", "th-1"))
            self.assertEqual(rows[missing][0], "approved")
            self.assertIsNone(rows[missing][3])
            self.assertEqual(rows[recent][0], "sending")
            self.assertEqual(conn.execute(settle, (found, None, None)).fetchone()[0], "gone", "settled once")
            as_owner(conn, False)

    def test_the_job_sends_only_when_switched_on_and_up_to_the_limit(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            conn.execute("update public.owner_settings set daily_limit = 3 where owner_id = %s", (OWNER,))
            ids = [fx.message(fx.business(f"Auto {index}"), f"x@auto{index}.example", status="approved") for index in range(5)]
            due = "select message_id from public.scheduler_first_emails(%s, %s)"
            self.assertEqual(conn.execute(due, (KEY, 6)).fetchall(), [], "off by default")
            self.assertFalse(conn.execute("select auto_send from public.scheduler_sender(%s)", (KEY,)).fetchone()[0])
            conn.execute("update public.owner_settings set auto_send = true where owner_id = %s", (OWNER,))
            self.assertEqual([row[0] for row in conn.execute(due, (KEY, 6)).fetchall()], ids[:3], "oldest approval first, at most the limit")
            self.assertEqual(len(conn.execute(due, (KEY, 2)).fetchall()), 2)
            to, label = conn.execute("select to_email, label from public.scheduler_claim_message(%s, %s)", (KEY, ids[0])).fetchone()
            self.assertEqual(to, "x@auto0.example")
            conn.execute("select public.scheduler_finish_message(%s, %s, true, 'gm', 'th', null)", (KEY, ids[0]))
            conn.execute("select * from public.scheduler_claim_message(%s, %s)", (KEY, ids[1]))
            conn.execute("select public.scheduler_release_message(%s, %s, 'Gmail asked to slow down')", (KEY, ids[1]))
            self.assertEqual(conn.execute("select status, claimed_at from public.messages where id = %s", (ids[1],)).fetchone(), ("approved", None))
            self.assertEqual(len(conn.execute(due, (KEY, 6)).fetchall()), 2, "one slot used by the sent email")
            self.assertEqual(conn.execute("select stage from public.businesses b join public.messages m on m.business_id = b.id where m.id = %s",
                                          (ids[0],)).fetchone()[0], "contacted")
            with self.assertRaisesRegex(Exception, "Unknown scheduler key"):
                conn.execute(due, ("x" * 64, 6))

    def test_the_job_honours_unsubscribe_requests_and_refusals(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            lead = fx.business("Unsubscriber")
            fx.message(lead, "stop@stop.example", status="sent")
            self.assertTrue(conn.execute("select public.scheduler_stop_emailing(%s, 'STOP@stop.example')", (KEY,)).fetchone()[0])
            self.assertFalse(conn.execute("select public.scheduler_stop_emailing(%s, 'stop@stop.example')", (KEY,)).fetchone()[0], "once")
            self.assertFalse(conn.execute("select public.scheduler_stop_emailing(%s, 'never@never.example')", (KEY,)).fetchone()[0],
                             "only people you emailed")
            self.assertEqual(conn.execute("select reason from public.suppressions where owner_id = %s and email = 'stop@stop.example'", (OWNER,)).fetchone()[0],
                             "unsubscribed")
            other = fx.message(fx.business("Excluded"), "x@x.example", status="approved")
            conn.execute("select public.scheduler_cancel_message(%s, %s, 'Not sent: excluded')", (KEY, other))
            self.assertEqual(conn.execute("select status from public.messages where id = %s", (other,)).fetchone()[0], "cancelled")


class BulkAndApprovalTest(unittest.TestCase):
    def test_first_emails_claimed_and_recorded_in_bulk_with_your_per_run_number(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            conn.execute("update public.owner_settings set auto_send = true, daily_limit = 100, per_run_limit = 3 where owner_id = %s", (OWNER,))
            ids = [fx.message(fx.business(f"Bulk {index}"), f"x@bulk{index}.example", status="approved") for index in range(5)]
            due = [row[0] for row in conn.execute("select message_id from public.scheduler_first_emails(%s, 30)", (KEY,)).fetchall()]
            self.assertEqual(due, ids[:3], "your per-run number")
            # One already emailed at the same address: refused for good and taken out of the queue by the claim itself.
            dupe = fx.message(fx.business("Dupe"), "x@bulk0.example", status="approved")
            rows = conn.execute("select message_id, label, failure from public.scheduler_claim_messages(%s, %s)", (KEY, [ids[0], ids[1], ids[2]])).fetchall()
            self.assertTrue(all(row[1] and row[2] is None for row in rows))
            conn.execute("select public.scheduler_finish_messages(%s, %s::jsonb)", (KEY, json.dumps([
                {"id": str(ids[0]), "outcome": "delivered", "gmail_message": "g0", "gmail_thread": "t0"},
                {"id": str(ids[1]), "outcome": "failed", "failure": "Invalid To header"},
                {"id": str(ids[2]), "outcome": "retry", "failure": "slow down"}])))
            status = dict(conn.execute("select id, status from public.messages where id = any(%s)", (ids + [dupe],)).fetchall())
            self.assertEqual([status[i] for i in ids[:3]], ["sent", "failed", "approved"])
            failure = conn.execute("select failure from public.scheduler_claim_messages(%s, %s)", (KEY, [dupe])).fetchone()[0]
            self.assertRegex(failure, "^Not sent:")
            self.assertEqual(conn.execute("select status from public.messages where id = %s", (dupe,)).fetchone()[0], "cancelled")
            as_owner(conn)
            with self.assertRaisesRegex(Exception, "from 1 to 30"):
                conn.execute("select public.set_per_run_limit(31)")
            conn.execute("select public.set_per_run_limit(30)")
            as_owner(conn, False)

    def test_automatic_approval_facts_and_approval(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            lead = fx.business("Approve Me")
            conn.execute("update public.businesses set country = 'GB' where id = %s", (lead,))
            draft = fx.message(lead, "hello@approve.example")
            facts = "select message_id, country, entity_type, contact_status, suppressed, confirmed_website, conflict from public.scheduler_drafts_to_approve(%s, 300)"
            self.assertEqual(conn.execute(facts, (KEY,)).fetchall(), [], "off by default")
            self.assertEqual(conn.execute("select public.scheduler_approve_drafts(%s, %s::jsonb)", (KEY, json.dumps([{"id": str(draft), "eligibility": {}}]))).fetchone()[0], 0)
            conn.execute("update public.owner_settings set auto_approve = true where owner_id = %s", (OWNER,))
            row = conn.execute(facts, (KEY,)).fetchone()
            self.assertEqual(row[:2], (draft, "GB"))
            self.assertIsNone(row[6])
            approved = conn.execute("select public.scheduler_approve_drafts(%s, %s::jsonb)", (KEY, json.dumps([{"id": str(draft), "eligibility": {"auto_approved": True}}]))).fetchone()[0]
            self.assertEqual(approved, 1)
            self.assertEqual(conn.execute("select status, approved_at is not null, eligibility->>'auto_approved' from public.messages where id = %s", (draft,)).fetchone(),
                             ("approved", True, "true"))

    def test_followups_claimed_and_recorded_in_bulk(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            # Unknown targets come back as skipped; empty lists do nothing.
            rows = conn.execute("select followup_id, outcome from public.scheduler_claim_followups(%s, %s, false)", (KEY, ["00000000-0000-4000-8000-000000000000"])).fetchall()
            self.assertEqual([r[1] for r in rows], ["skip"])
            self.assertEqual(conn.execute("select public.scheduler_finish_followups(%s, '[]'::jsonb)", (KEY,)).fetchone()[0], 0)
            conn.execute("select public.scheduler_postpone_followups(%s, '{}'::uuid[], 'x')", (KEY,))
            self.assertEqual(conn.execute("select count(*) from public.scheduler_followups_due(%s, 30)", (KEY,)).fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main()
