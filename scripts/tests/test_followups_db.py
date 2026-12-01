"""Follow-ups stage 3 in the database: scheduling (local dates, weekends, holidays, quiet days, holds), the calendar's
links to emails, automatic cancelling, the duplicate-check exception, and that nothing can be sent yet."""
import datetime as dt
import hashlib
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import followup_prep as fp  # noqa: E402

OWNER = "eeee1111-1111-4111-8111-111111111111"
KEY = "f" * 64


def connect():
    import psycopg
    return psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True)


def as_owner(conn, on=True):
    conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (OWNER if on else "",))


class Fixture:
    def __init__(self, conn):
        self.conn = conn
        conn.execute("select set_config('request.jwt.claim.sub', '', false)")
        for table in ("followups", "messages", "businesses", "scheduler_keys"):
            conn.execute(f"delete from public.{table} where owner_id = %s", (OWNER,))
        conn.execute("delete from public.suppressions where owner_id = %s", (OWNER,))
        # The history is permanent; only on this throwaway test database are this owner's earlier test rows cleared.
        conn.execute("alter table public.contact_history disable trigger contact_history_protect_rows")
        conn.execute("delete from public.contact_history where owner_id = %s", (OWNER,))
        conn.execute("alter table public.contact_history enable trigger contact_history_protect_rows")
        conn.execute("delete from public.owner_settings where owner_id = %s", (OWNER,))
        conn.execute("insert into auth.users (id) values (%s) on conflict do nothing", (OWNER,))
        conn.execute("insert into public.profiles (id) values (%s) on conflict do nothing", (OWNER,))
        conn.execute("insert into public.owner_settings (owner_id, sender_name, postal_address) values (%s, 'Chris', 'Worldwide')", (OWNER,))
        stored, coverage, _ = fp.build_holidays([2037, 2038], fetch=lambda url: [] if "nager" in url else {})
        fp.store_holidays(conn, [2037, 2038], stored, coverage)

    def business(self, name, zone="America/Chicago", code="US-TX", status="confirmed"):
        identity = hashlib.sha256(name.encode()).hexdigest()
        lead = self.conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
            values (%s, %s, %s, 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""", (OWNER, identity, name)).fetchone()[0]
        self.conn.execute("""update public.businesses set review_status = 'qualified', website_verdict = 'no_website_found', subdivision_code = %s,
            time_zone = %s, location_status = %s where id = %s""", (code, zone, status, lead))
        return lead

    def message(self, lead, to, step=0, parent=None, status="draft", sent_at=None):
        message = self.conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by, sequence_step, parent_message_id)
            values (%s, %s, %s, 'A website for you', 'Body text long enough', 'template', %s, %s) returning id""",
                                    (OWNER, lead, to, step, parent)).fetchone()[0]
        if status in ("approved", "sent"):
            self.conn.execute("update public.messages set status = 'approved' where id = %s", (message,))
        if status == "sent":
            self.conn.execute("select set_config('leadhunter.send', 'on', false)")
            self.conn.execute("update public.messages set status = 'sent', sent_at = %s where id = %s", (sent_at or dt.datetime.now(dt.timezone.utc), message))
            self.conn.execute("select set_config('leadhunter.send', '', false)")
        return message

    def followup(self, lead, root, step, counted_from):
        target = self.conn.execute("""insert into public.followups (owner_id, business_id, root_message_id, step, counted_from)
            values (%s, %s, %s, %s, %s) returning id""", (OWNER, lead, root, step, counted_from)).fetchone()[0]
        self.conn.execute("select public.plan_followup(%s)", (target,))
        return target

    def row(self, target):
        return self.conn.execute("select status, due_date, scheduled_date, reason, window_start, time_zone from public.followups where id = %s",
                                 (target,)).fetchone()

    def enable(self):
        as_owner(self.conn)
        self.conn.execute("select public.set_followups_enabled(true)")
        as_owner(self.conn, False)


class SchedulingTest(unittest.TestCase):
    def test_the_users_example_and_moves(self):
        with connect() as conn:
            fx = Fixture(conn)
            lead = fx.business("Example Barber NY", zone="America/New_York", code="US-NY")
            root = fx.message(lead, "example@shop.example", status="sent", sent_at=dt.datetime(2037, 11, 24, 15, tzinfo=dt.timezone.utc))
            # Follow-up 2 counted from Follow-up 1 sent on Tue Dec 1, 2037: due Fri Jan 1, 2038 (New Year's Day) -> Mon Jan 4.
            second = fx.followup(lead, root, 2, dt.datetime(2037, 12, 1, 15, tzinfo=dt.timezone.utc))
            status, due, scheduled, reason, starts, zone = fx.row(second)
            self.assertEqual((status, due, scheduled), ("scheduled", dt.date(2038, 1, 1), dt.date(2038, 1, 4)))
            self.assertIn("New Year", reason)
            self.assertIn("weekend", reason)
            self.assertEqual(starts, dt.datetime(2038, 1, 4, 15, tzinfo=dt.timezone.utc), "10:00 New York time (UTC-5 in winter)")
            # Follow-up 1 for an email sent Fri Nov 20: due Fri Nov 27, the day after Thanksgiving (quiet day) -> Mon Nov 30.
            first = fx.followup(lead, fx.message(lead, "x@other.example", status="sent", sent_at=dt.datetime(2037, 11, 20, 17, tzinfo=dt.timezone.utc)),
                                1, dt.datetime(2037, 11, 20, 17, tzinfo=dt.timezone.utc))
            self.assertEqual(fx.row(first)[1:3], (dt.date(2037, 11, 27), dt.date(2037, 11, 30)))
            self.assertIn("quiet day", fx.row(first)[3])

    def test_local_dates_and_daylight_saving(self):
        with connect() as conn:
            fx = Fixture(conn)
            # 11 PM Tuesday in New York is Wednesday in UTC: the business's own date counts.
            lead = fx.business("Night Owl NY", zone="America/New_York", code="US-NY")
            sent = dt.datetime(2038, 3, 3, 4, 30, tzinfo=dt.timezone.utc)  # Tue Mar 2, 11:30 PM in New York
            target = fx.followup(lead, fx.message(lead, "night@owl.example", status="sent", sent_at=sent), 1, sent)
            self.assertEqual(fx.row(target)[1], dt.date(2038, 3, 9), "Tue Mar 2 local + 7 days")
            # Mar 9, 2038 is after the switch to summer time (Mar 14 is the switch): check a date after it.
            later = dt.datetime(2038, 3, 10, 16, tzinfo=dt.timezone.utc)
            target2 = fx.followup(lead, fx.message(lead, "dst@owl.example", status="sent", sent_at=later), 1, later)
            self.assertEqual(fx.row(target2)[2], dt.date(2038, 3, 17))
            self.assertEqual(fx.row(target2)[4], dt.datetime(2038, 3, 17, 14, tzinfo=dt.timezone.utc), "10:00 EDT = 14:00 UTC after the clocks change")

    def test_holds_never_guess(self):
        with connect() as conn:
            fx = Fixture(conn)
            unknown = fx.business("Unsure Location", zone=None, status="needs_review")
            root = fx.message(unknown, "unsure@loc.example", status="sent")
            held = fx.followup(unknown, root, 1, dt.datetime(2037, 11, 25, 15, tzinfo=dt.timezone.utc))
            self.assertEqual(fx.row(held)[0], "held")
            self.assertIn("location", fx.row(held)[3])
            # You confirm the time zone: it is scheduled at once.
            as_owner(conn)
            conn.execute("select public.confirm_lead_location(%s, 'America/Chicago')", (unknown,))
            as_owner(conn, False)
            self.assertEqual(fx.row(held)[0], "scheduled")
            # No holiday data for that year: held, not scheduled on a possible holiday.
            far = fx.followup(fx.business("Far Future"), fx.message(fx.business("Far Future 2"), "far@future.example", status="sent"), 1,
                              dt.datetime(2045, 3, 4, 15, tzinfo=dt.timezone.utc))
            self.assertEqual(fx.row(far)[0], "held")
            self.assertIn("no holiday data", fx.row(far)[3])


class LifecycleTest(unittest.TestCase):
    def test_only_emails_sent_after_switching_on_and_the_full_sequence(self):
        import psycopg
        with connect() as conn:
            fx = Fixture(conn)
            lead = fx.business("Sequence Shop")
            before = fx.message(lead, "before@shop.example", status="sent")
            self.assertEqual(conn.execute("select count(*) from public.followups where root_message_id = %s", (before,)).fetchone()[0], 0,
                             "switched off: never enrolled")
            fx.enable()
            lead2 = fx.business("Sequence Shop Two")
            root = fx.message(lead2, "owner@sequence.example", status="sent")
            first = conn.execute("select id, status, step from public.followups where root_message_id = %s", (root,)).fetchone()
            self.assertEqual(first[1:], ("scheduled", 1))

            # The app prepares the draft; the duplicate check lets exactly this follow-up through.
            draft = fx.message(lead2, "owner@sequence.example", step=1, parent=root)
            conn.execute("update public.followups set status = 'drafted', message_id = %s where id = %s", (draft, first[0]))
            conflict = lambda message, to="owner@sequence.example": conn.execute(  # noqa: E731
                "select public.outreach_conflict(%s, %s, %s, 'approve')", (lead2, to, message)).fetchone()[0]
            self.assertIsNone(conflict(draft))
            self.assertIn("does not match", conflict(draft, "someone@else.example"))
            # A second Follow-up 1 for the same email is refused by the database itself.
            with self.assertRaises(psycopg.errors.UniqueViolation):
                fx.message(lead2, "owner@sequence.example", step=1, parent=root)
            early_second = fx.message(lead2, "owner@sequence.example", step=2, parent=root)
            self.assertIn("Follow-up 1 has not been sent", conflict(early_second))
            conn.execute("delete from public.messages where id = %s", (early_second,))
            # A brand-new first email to the same address is still refused (unchanged rule).
            other_lead = fx.business("Copy Of Sequence Shop")
            self.assertIsNotNone(conn.execute("select public.outreach_conflict(%s, 'owner@sequence.example', null, 'draft')", (other_lead,)).fetchone()[0])

            # Approved follow-ups cannot be sent yet (stage 4 sends them at their time).
            conn.execute("update public.messages set status = 'approved' where id = %s", (draft,))
            self.assertEqual(conn.execute("select status from public.followups where id = %s", (first[0],)).fetchone()[0], "approved")
            as_owner(conn)
            with self.assertRaises(psycopg.Error) as refused:
                conn.execute("select * from public.claim_message(%s)", (draft,))
            self.assertIn("sent automatically at their scheduled time", str(refused.exception), "never through the manual send step")
            as_owner(conn, False)

            # Follow-up 1 sent (simulated) -> Follow-up 2 created, counted from that send; Follow-up 2 sent -> closed for good.
            conn.execute("select set_config('leadhunter.send', 'on', false)")
            conn.execute("update public.messages set status = 'sent', sent_at = now() where id = %s", (draft,))
            second = conn.execute("select id, status from public.followups where root_message_id = %s and step = 2", (root,)).fetchone()
            self.assertEqual(second[1], "scheduled")
            final = fx.message(lead2, "owner@sequence.example", step=2, parent=root)
            conn.execute("update public.followups set status = 'drafted', message_id = %s where id = %s", (final, second[0]))
            conn.execute("update public.messages set status = 'approved' where id = %s", (final,))
            conn.execute("update public.messages set status = 'sent', sent_at = now() where id = %s", (final,))
            conn.execute("select set_config('leadhunter.send', '', false)")
            closed = conn.execute("select sequence_closed_at is not null, closed_reason from public.contact_history where owner_id = %s "
                                  "and email = 'owner@sequence.example'", (OWNER,)).fetchone()
            self.assertEqual(closed[0], True)
            self.assertIn("Follow-up 2", closed[1])
            # A third follow-up is impossible.
            with self.assertRaises(psycopg.Error):
                fx.message(lead2, "owner@sequence.example", step=3, parent=root)

    def test_reply_unsubscribe_bounce_and_do_not_contact_cancel(self):
        with connect() as conn:
            fx = Fixture(conn)
            fx.enable()
            cases = {}
            for name in ("Replied", "Unsubscribed", "Bounced", "Blocked"):
                lead = fx.business(f"Cancel {name}")
                root = fx.message(lead, f"{name.lower()}@cancel.example", status="sent")
                draft = fx.message(lead, f"{name.lower()}@cancel.example", step=1, parent=root)
                conn.execute("update public.followups set status = 'drafted', message_id = %s where root_message_id = %s", (draft, root))
                cases[name] = (lead, root, draft)
            conn.execute("select set_config('leadhunter.send', 'on', false)")
            conn.execute("update public.messages set replied_at = now() where id = %s", (cases["Replied"][1],))
            conn.execute("select set_config('leadhunter.send', '', false)")
            conn.execute("insert into public.suppressions (owner_id, email, reason) values (%s, 'unsubscribed@cancel.example', 'unsubscribed')", (OWNER,))
            conn.execute("insert into public.suppressions (owner_id, email, reason) values (%s, 'bounced@cancel.example', 'bounced')", (OWNER,))
            conn.execute("update public.businesses set review_status = 'do_not_contact' where id = %s", (cases["Blocked"][0],))
            expected = {"Replied": "They replied", "Unsubscribed": "They unsubscribed", "Bounced": "Their address bounced", "Blocked": "Marked Do Not Contact"}
            for name, (lead, root, draft) in cases.items():
                status, reason = conn.execute("select status, reason from public.followups where root_message_id = %s", (root,)).fetchone()
                self.assertEqual((status, reason), ("cancelled", expected[name]), name)
                self.assertEqual(conn.execute("select status from public.messages where id = %s", (draft,)).fetchone()[0], "cancelled", name)

    def test_your_calendar_actions(self):
        import psycopg
        with connect() as conn:
            fx = Fixture(conn)
            lead = fx.business("Action Shop", zone="America/New_York", code="US-NY")
            root = fx.message(lead, "action@shop.example", status="sent", sent_at=dt.datetime(2037, 12, 20, 15, tzinfo=dt.timezone.utc))
            target = fx.followup(lead, root, 1, dt.datetime(2037, 12, 20, 15, tzinfo=dt.timezone.utc))
            as_owner(conn)
            with self.assertRaises(psycopg.Error, msg="a holiday is refused"):
                conn.execute("select public.move_followup(%s, '2038-01-01')", (target,))
            conn.execute("select public.move_followup(%s, '2038-01-05')", (target,))
            self.assertEqual(fx.row(target)[2], dt.date(2038, 1, 5))
            conn.execute("select public.skip_followup(%s)", (target,))
            as_owner(conn, False)
            self.assertEqual(fx.row(target)[0], "skipped")
            closed = conn.execute("select sequence_closed_at is not null from public.contact_history where owner_id = %s and email = 'action@shop.example'",
                                  (OWNER,)).fetchone()[0]
            self.assertTrue(closed, "skipping ends the sequence for good")


class SchedulerJobTest(unittest.TestCase):
    def test_the_job_prepares_drafts_only_when_switched_on(self):
        with connect() as conn:
            fx = Fixture(conn)
            as_owner(conn)
            conn.execute("select public.scheduler_register(%s)", (hashlib.sha256(KEY.encode()).hexdigest(),))
            as_owner(conn, False)
            lead = fx.business("Job Shop", zone="America/Chicago")
            # A first email whose Follow-up 1 falls on a sending day within the next 3 days (whatever today is).
            today = conn.execute("select (now() at time zone 'America/Chicago')::date").fetchone()[0]
            now_local = conn.execute("select (now() at time zone 'America/Chicago')::time").fetchone()[0]
            days = [today + dt.timedelta(days=n) for n in range(0 if now_local < dt.time(15) else 1, 4)]
            day = next((d for d in days if conn.execute("select public.day_off_reason('US', 'US-TX', %s)", (d,)).fetchone()[0] is None), None)
            if day is None:
                self.skipTest("no sending day in the next 3 days (holidays), so nothing is due for preparation")
            sent = dt.datetime.combine(day - dt.timedelta(days=7), dt.time(18), dt.timezone.utc)
            root = fx.message(lead, "job@shop.example", status="sent", sent_at=sent)
            target = fx.followup(lead, root, 1, sent)
            self.assertEqual(conn.execute("select count(*) from public.scheduler_followups_to_prepare(%s)", (KEY,)).fetchone()[0], 0, "switched off")
            fx.enable()
            rows = conn.execute("select followup_id, step, to_email, root_subject from public.scheduler_followups_to_prepare(%s)", (KEY,)).fetchall()
            self.assertEqual([(r[0], r[1], r[2]) for r in rows], [(target, 1, "job@shop.example")])
            self.assertTrue(conn.execute("select public.scheduler_save_followup_draft(%s, %s, 'Re: A website for you', 'Hi there,\n\nFollowing up.')",
                                         (KEY, target)).fetchone()[0])
            self.assertFalse(conn.execute("select public.scheduler_save_followup_draft(%s, %s, 'x', 'y')", (KEY, target)).fetchone()[0], "never twice")
            draft = conn.execute("select m.status, m.sequence_step, m.parent_message_id, m.to_email from public.messages m join public.followups f on f.message_id = m.id "
                                 "where f.id = %s", (target,)).fetchone()
            self.assertEqual(draft, ("draft", 1, root, "job@shop.example"))


if __name__ == "__main__":
    unittest.main()


class SendingTest(unittest.TestCase):
    """Stage 4: the locked claim, dry run, missed windows, unknown results and the daily-limit reservation."""

    def setup(self, conn, mode="live"):
        import threading  # noqa: F401
        fx = Fixture(conn)
        as_owner(conn)
        conn.execute("select public.scheduler_register(%s)", (hashlib.sha256(KEY.encode()).hexdigest(),))
        as_owner(conn, False)
        fx.enable()
        conn.execute("update public.owner_settings set followups_sending = %s, daily_limit = 50 where owner_id = %s", (mode, OWNER))
        lead = fx.business("Send Shop " + mode, zone="America/Chicago")
        root = fx.message(lead, f"send-{mode}@shop.example", status="sent")
        target = conn.execute("select id from public.followups where root_message_id = %s and step = 1", (root,)).fetchone()[0]
        draft = fx.message(lead, f"send-{mode}@shop.example", step=1, parent=root)
        conn.execute("update public.followups set status = 'drafted', message_id = %s where id = %s", (draft, target))
        conn.execute("update public.messages set status = 'approved' where id = %s", (draft,))
        # Its sending window is open now.
        conn.execute("update public.followups set window_start = now() - interval '1 minute', window_end = now() + interval '1 hour', "
                     "scheduled_date = (now() at time zone 'America/Chicago')::date where id = %s", (target,))
        return fx, lead, root, target, draft

    def claim(self, conn, target, dry_run=False):
        return conn.execute("select outcome, label, detail from public.scheduler_claim_followup(%s, %s, %s)", (KEY, target, dry_run)).fetchone()

    def test_dry_run_records_once_and_sends_nothing(self):
        with connect() as conn:
            fx, lead, root, target, draft = self.setup(conn, "dry_run")
            self.assertEqual([r[0] for r in conn.execute("select followup_id from public.scheduler_followups_due(%s)", (KEY,)).fetchall()], [target])
            self.assertEqual(self.claim(conn, target, True)[0], "dry_run")
            self.assertEqual(self.claim(conn, target, True)[0], "dry_run")
            history = conn.execute("select history from public.followups where id = %s", (target,)).fetchone()[0]
            self.assertEqual(sum(1 for e in history if e["event"] == "dry run"), 1, "recorded once per day, not every 15 minutes")
            self.assertEqual(conn.execute("select status from public.messages where id = %s", (draft,)).fetchone()[0], "approved", "nothing sent")

    def test_claimed_exactly_once_then_recorded(self):
        import threading
        with connect() as conn:
            fx, lead, root, target, draft = self.setup(conn)
            results, barrier = [], threading.Barrier(2)

            def run():
                with connect() as other:
                    barrier.wait()
                    results.append(other.execute("select outcome from public.scheduler_claim_followup(%s, %s, false)", (KEY, target)).fetchone()[0])

            threads = [threading.Thread(target=run) for _ in range(2)]
            for t in threads: t.start()
            for t in threads: t.join()
            self.assertEqual(sorted(results), ["claimed", "skip"], "two runs at once: one sends")
            label = conn.execute("select app_label from public.messages where id = %s", (draft,)).fetchone()[0]
            self.assertTrue(label.startswith("fu-"))
            conn.execute("select public.scheduler_finish_followup(%s, %s, 'delivered', 'g1', 't1', null)", (KEY, target))
            self.assertEqual(conn.execute("select status from public.followups where id = %s", (target,)).fetchone()[0], "sent")
            self.assertEqual(conn.execute("select status from public.followups where root_message_id = %s and step = 2", (root,)).fetchone()[0], "scheduled",
                             "Follow-up 2 is planned from Follow-up 1's actual send")
            self.assertEqual(conn.execute("select emails_sent from public.contact_history where owner_id = %s and email = 'send-live@shop.example'",
                                          (OWNER,)).fetchone()[0], 2)

    def test_reply_limit_and_window_are_respected(self):
        with connect() as conn:
            fx, lead, root, target, draft = self.setup(conn)
            conn.execute("update public.owner_settings set daily_limit = 1 where owner_id = %s", (OWNER,))
            outcome = self.claim(conn, target)
            self.assertEqual(outcome[:1] + (outcome[2],), ("skip", "daily limit reached"))
            moved = conn.execute("select scheduled_date > (now() at time zone 'America/Chicago')::date, reason from public.followups where id = %s",
                                 (target,)).fetchone()
            self.assertTrue(moved[0])
            self.assertIn("Daily sending limit", moved[1])
            # Outside its window: not sent.
            conn.execute("update public.owner_settings set daily_limit = 50 where owner_id = %s", (OWNER,))
            self.assertEqual(self.claim(conn, target)[2], "outside its sending window")
            # A reply found at the last moment cancels it.
            conn.execute("update public.followups set window_start = now() - interval '1 minute', window_end = now() + interval '1 hour' where id = %s", (target,))
            conn.execute("select public.scheduler_record_thread_state(%s, %s, 'replied')", (KEY, root))
            self.assertEqual(conn.execute("select status, reason from public.followups where id = %s", (target,)).fetchone(), ("cancelled", "They replied"))

    def test_missed_window_moves_and_unknown_result_waits_for_you(self):
        with connect() as conn:
            fx, lead, root, target, draft = self.setup(conn)
            conn.execute("update public.followups set window_start = now() - interval '7 hours', window_end = now() - interval '1 hour' where id = %s", (target,))
            conn.execute("select * from public.scheduler_followups_due(%s)", (KEY,)).fetchall()
            row = conn.execute("select window_start > now(), reason from public.followups where id = %s", (target,)).fetchone()
            self.assertTrue(row[0], "moved to its next sending day, never sent late")
            self.assertIn("Missed its sending window", row[1])
            # Claimed, then the result is unknown: listed after 2 minutes, then waits for your decision.
            conn.execute("update public.followups set window_start = now() - interval '1 minute', window_end = now() + interval '1 hour' where id = %s", (target,))
            self.assertEqual(self.claim(conn, target)[0], "claimed")
            conn.execute("update public.followups set updated_at = now() - interval '20 minutes' where id = %s", (target,))
            self.assertEqual([r[0] for r in conn.execute("select followup_id from public.scheduler_unresolved_followups(%s)", (KEY,)).fetchall()], [target])
            conn.execute("select public.scheduler_followup_needs_decision(%s, %s)", (KEY, target))
            self.assertEqual(conn.execute("select status from public.followups where id = %s", (target,)).fetchone()[0], "needs_decision")
            self.assertEqual(self.claim(conn, target)[0], "skip", "never resent while it waits for you")
            as_owner(conn)
            conn.execute("select public.resolve_followup(%s, false)", (target,))
            as_owner(conn, False)
            self.assertEqual(conn.execute("select f.status, m.status from public.followups f join public.messages m on m.id = f.message_id where f.id = %s",
                                          (target,)).fetchone(), ("approved", "approved"))

    def test_first_emails_leave_room_for_followups_due_today(self):
        import psycopg
        with connect() as conn:
            fx, lead, root, target, draft = self.setup(conn)
            sent = conn.execute("select count(*) from public.messages where owner_id = %s and status in ('sending', 'sent')", (OWNER,)).fetchone()[0]
            conn.execute("update public.owner_settings set daily_limit = %s where owner_id = %s", (sent + 1, OWNER))
            other = fx.business("First Email Shop")
            first = fx.message(other, "first@email.example", status="approved")
            as_owner(conn)
            with self.assertRaises(psycopg.Error) as refused:
                conn.execute("select * from public.claim_message(%s)", (first,))
            as_owner(conn, False)
            self.assertIn("kept for follow-ups", str(refused.exception))
            self.assertEqual(self.claim(conn, target)[0], "claimed", "the follow-up gets its slot")
