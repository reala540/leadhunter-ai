"""Database checks for the scheduled job (follow-ups, stage 1) and for duplicate-send safety.

Runs against the local test database (TEST_DATABASE_URL) with the app's migrations applied."""
import hashlib
import os
import threading
import unittest

OWNER = "cccc1111-1111-4111-8111-111111111111"
KEY = "k" * 64
KEY_HASH = hashlib.sha256(KEY.encode()).hexdigest()


def connect():
    import psycopg
    return psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True)


def as_owner(conn):
    conn.execute("select set_config('request.jwt.claim.sub', %s, false)", (OWNER,))


def reset(conn):
    conn.execute("select set_config('request.jwt.claim.sub', '', false)")
    conn.execute("delete from public.scheduler_tests where owner_id = %s", (OWNER,))
    conn.execute("delete from public.scheduler_heartbeats where owner_id = %s", (OWNER,))
    conn.execute("delete from public.scheduler_keys where owner_id = %s", (OWNER,))
    conn.execute("delete from public.messages where owner_id = %s", (OWNER,))
    conn.execute("delete from public.businesses where owner_id = %s", (OWNER,))
    conn.execute("delete from public.owner_settings where owner_id = %s", (OWNER,))
    # The contact history is permanent; only on this throwaway test database are this owner's earlier test rows cleared.
    conn.execute("alter table public.contact_history disable trigger contact_history_protect_rows")
    conn.execute("delete from public.contact_history where owner_id = %s", (OWNER,))
    conn.execute("alter table public.contact_history enable trigger contact_history_protect_rows")
    conn.execute("delete from public.profiles where id = %s", (OWNER,))
    conn.execute("delete from auth.users where id = %s", (OWNER,))
    conn.execute("insert into auth.users (id) values (%s)", (OWNER,))
    conn.execute("insert into public.profiles (id) values (%s)", (OWNER,))


class SchedulerKeyTest(unittest.TestCase):
    def test_only_the_registered_key_works_and_a_test_is_taken_once(self):
        import psycopg
        with connect() as conn:
            reset(conn)
            # Registering needs you, signed in.
            with self.assertRaises(psycopg.Error):
                conn.execute("select public.scheduler_register(%s)", (KEY_HASH,))
            as_owner(conn)
            conn.execute("select public.scheduler_register(%s)", (KEY_HASH,))
            conn.execute("select set_config('request.jwt.claim.sub', '', false)")

            # The job (no user) with the right key records heartbeats; a wrong or missing key is refused.
            beat = conn.execute("select public.scheduler_heartbeat(%s, 'cloudflare', '*/15 * * * *', 'v1', '{}')", (KEY,)).fetchone()[0]
            self.assertEqual(beat, {"gmail_test_waiting": False})
            for wrong in ["x" * 64, "", None]:
                with self.assertRaises(psycopg.Error):
                    conn.execute("select public.scheduler_heartbeat(%s, 'cloudflare', '', '', '{}')", (wrong,))
            self.assertEqual(conn.execute("select count(*) from public.scheduler_heartbeats where owner_id = %s", (OWNER,)).fetchone()[0], 1)

            # Asking twice gives one waiting test.
            as_owner(conn)
            first = conn.execute("select public.request_gmail_test()").fetchone()[0]
            second = conn.execute("select public.request_gmail_test()").fetchone()[0]
            self.assertIsNotNone(first)
            self.assertIsNone(second, "only one Gmail test can be waiting")
            conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            beat = conn.execute("select public.scheduler_heartbeat(%s, 'cloudflare', '', '', '{}')", (KEY,)).fetchone()[0]
            self.assertEqual(beat, {"gmail_test_waiting": True})

            # Two jobs starting the test at the same moment: exactly one gets it.
            conn.execute("insert into public.owner_settings (owner_id, gmail_address, gmail_token) values (%s, 'me@example.org', 'v1.x.y.z')", (OWNER,))
            results, barrier = [], threading.Barrier(2)

            def start():
                with connect() as other:
                    barrier.wait()
                    results.append(other.execute("select * from public.scheduler_gmail_test_start(%s)", (KEY,)).fetchall())

            threads = [threading.Thread(target=start) for _ in range(2)]
            for thread in threads: thread.start()
            for thread in threads: thread.join()
            taken = [rows for rows in results if rows]
            self.assertEqual(len(taken), 1, "one job takes the test, the other gets nothing")
            self.assertEqual(taken[0][0][1], "me@example.org")
            conn.execute("select public.scheduler_gmail_test_finish(%s, %s, true, '{\"sent\": true}')", (KEY, first))
            self.assertEqual(conn.execute("select status from public.scheduler_tests where id = %s", (first,)).fetchone()[0], "passed")

    def test_the_job_role_cannot_read_or_change_anything_else(self):
        import psycopg
        with connect() as conn:
            reset(conn)
            as_owner(conn)
            conn.execute("select public.scheduler_register(%s)", (KEY_HASH,))
            conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            conn.execute("set role anon")
            try:
                conn.execute("select public.scheduler_heartbeat(%s, 'github', '', '', '{}')", (KEY,))
                for statement in ["select * from public.scheduler_keys", "select * from public.messages",
                                  "select public.scheduler_register('" + "0" * 64 + "')", "select public.request_gmail_test()"]:
                    with self.assertRaises(psycopg.Error, msg=statement):
                        conn.execute(statement)
            finally:
                conn.execute("reset role")


class DuplicateSendTest(unittest.TestCase):
    """Two senders (for example Cloudflare's timer and the GitHub backup) claiming the same email at the same moment."""

    def test_an_email_is_claimed_for_sending_exactly_once(self):
        with connect() as conn:
            reset(conn)
            conn.execute("insert into public.owner_settings (owner_id, daily_limit) values (%s, 50)", (OWNER,))
            business = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'Ace Barber', 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""", (OWNER, "e" * 64)).fetchone()[0]
            conn.execute("update public.businesses set review_status = 'qualified', website_verdict = 'no_website_found' where id = %s", (business,))
            wins_total = 0
            for round_number in range(15):
                conn.execute("delete from public.messages where owner_id = %s", (OWNER,))
                message = conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
                    values (%s, %s, 'ace@example.org', 'Hi', 'Body text long enough', 'template') returning id""", (OWNER, business)).fetchone()[0]
                conn.execute("update public.messages set status = 'approved' where id = %s", (message,))
                outcomes, barrier = [], threading.Barrier(2)

                def claim():
                    with connect() as sender:
                        as_owner(sender)
                        barrier.wait()
                        try:
                            rows = sender.execute("select * from public.claim_message(%s)", (message,)).fetchall()
                            outcomes.append(("claimed", len(rows)))
                        except Exception as error:  # noqa: BLE001
                            outcomes.append(("refused", str(error).splitlines()[0]))

                threads = [threading.Thread(target=claim) for _ in range(2)]
                for thread in threads: thread.start()
                for thread in threads: thread.join()
                wins = [item for item in outcomes if item[0] == "claimed"]
                self.assertEqual(len(wins), 1, f"round {round_number}: {outcomes}")
                refusal = [item for item in outcomes if item[0] == "refused"][0][1]
                self.assertIn("not approved", refusal)
                self.assertEqual(conn.execute("select status from public.messages where id = %s", (message,)).fetchone()[0], "sending")
                wins_total += 1
                # Marked as being sent, it can never be claimed again (no blind retry).
                as_owner(conn)
                with self.assertRaises(Exception):
                    conn.execute("select * from public.claim_message(%s)", (message,))
                conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            self.assertEqual(wins_total, 15)



class DailyLimitTest(unittest.TestCase):
    """The daily sending limit: 50 by default, any whole number from 1 to 500, and the send step obeys it."""

    def test_limits_from_1_to_500_are_kept_and_others_refused(self):
        import psycopg
        with connect() as conn:
            reset(conn)
            conn.execute("insert into public.owner_settings (owner_id) values (%s)", (OWNER,))
            self.assertEqual(conn.execute("select daily_limit from public.owner_settings where owner_id = %s", (OWNER,)).fetchone()[0], 50)
            for value in (1, 120, 200, 201, 500):
                conn.execute("update public.owner_settings set daily_limit = %s where owner_id = %s", (value, OWNER))
                self.assertEqual(conn.execute("select daily_limit from public.owner_settings where owner_id = %s", (OWNER,)).fetchone()[0], value)
            for value in (0, -5, 501, 10000):
                with self.assertRaises(psycopg.Error, msg=value):
                    conn.execute("update public.owner_settings set daily_limit = %s where owner_id = %s", (value, OWNER))
            self.assertEqual(conn.execute("select daily_limit from public.owner_settings where owner_id = %s", (OWNER,)).fetchone()[0], 500,
                             "a refused value leaves the saved limit unchanged")

    def test_the_send_step_stops_at_a_custom_limit(self):
        with connect() as conn:
            reset(conn)
            conn.execute("insert into public.owner_settings (owner_id, daily_limit) values (%s, 2)", (OWNER,))
            claimed, refusals = 0, []
            for index in range(3):
                business = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                    values (%s, %s, %s, 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""",
                    (OWNER, str(index) * 64, f"Shop {index}")).fetchone()[0]
                message = conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
                    values (%s, %s, %s, 'Hi', 'Body text long enough', 'template') returning id""", (OWNER, business, f"shop{index}@example{index}.org")).fetchone()[0]
                conn.execute("update public.messages set status = 'approved' where id = %s", (message,))
                as_owner(conn)
                try:
                    conn.execute("select * from public.claim_message(%s)", (message,)).fetchall()
                    conn.execute("select set_config('leadhunter.send', 'on', false)")
                    conn.execute("update public.messages set status = 'sent', sent_at = now() where id = %s", (message,))
                    conn.execute("select set_config('leadhunter.send', '', false)")
                    claimed += 1
                except Exception as error:  # noqa: BLE001
                    refusals.append(str(error).splitlines()[0])
                conn.execute("select set_config('request.jwt.claim.sub', '', false)")
            self.assertEqual(claimed, 2)
            self.assertEqual(len(refusals), 1)
            self.assertIn("Daily sending limit reached", refusals[0])


class OneOpenEmailTest(unittest.TestCase):
    """Two drafting tasks saving a draft for the same business at the same moment: exactly one is kept."""

    def test_a_business_gets_one_open_first_email(self):
        import psycopg
        with connect() as conn:
            reset(conn)
            business = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                values (%s, %s, 'Ace Barber', 'US', 'Texas', 'Dallas', 'barber', '', 'unknown') returning id""", (OWNER, "f" * 64)).fetchone()[0]
            for round_number in range(10):
                conn.execute("delete from public.messages where owner_id = %s", (OWNER,))
                outcomes, barrier = [], threading.Barrier(2)

                def save_draft():
                    with connect() as drafter:
                        barrier.wait()
                        try:
                            drafter.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
                                values (%s, %s, 'ace@example.org', 'Hi', 'Body text long enough', 'ai')""", (OWNER, business))
                            outcomes.append("saved")
                        except psycopg.errors.UniqueViolation:
                            outcomes.append("refused")

                threads = [threading.Thread(target=save_draft) for _ in range(2)]
                for thread in threads: thread.start()
                for thread in threads: thread.join()
                self.assertEqual(sorted(outcomes), ["refused", "saved"], f"round {round_number}")
            # Once the email is sent (or the draft cancelled), the history stays and no open copy blocks anything.
            conn.execute("update public.messages set status = 'cancelled' where owner_id = %s", (OWNER,))
            conn.execute("""insert into public.messages (owner_id, business_id, to_email, subject, body, generated_by)
                values (%s, %s, 'ace@example.org', 'Hi', 'Body text long enough', 'ai')""", (OWNER, business))


if __name__ == "__main__":
    unittest.main()
