"""Autopilot in the database: dead addresses are never emailed again, new emails get the larger share of the daily limit,
and the scheduled job (which has no signed-in user) finds, drafts and checks conversations as the owner, without doing
anything twice."""
import datetime as dt
import hashlib
import json
import unittest

from test_followups_db import KEY, OWNER, Fixture, as_owner, connect


def register(conn):
    as_owner(conn)
    conn.execute("select public.scheduler_register(%s)", (hashlib.sha256(KEY.encode()).hexdigest(),))
    as_owner(conn, False)


def as_job(conn, sql, params=()):
    """Runs a call the way the scheduled job does: the public (anon) role, identified only by its key."""
    conn.execute("set role anon")
    try:
        return conn.execute(sql, params).fetchall()
    finally:
        conn.execute("reset role")


def autopilot(conn, on=True):
    as_owner(conn)
    conn.execute("select public.set_autopilot(%s)", (on,))
    as_owner(conn, False)


def sending(conn, message):
    conn.execute("select set_config('leadhunter.send', 'on', false)")
    conn.execute("update public.messages set status = 'sending', claimed_at = now() where id = %s", (message,))
    conn.execute("select set_config('leadhunter.send', '', false)")


def fail(conn, message, error):
    conn.execute("select set_config('leadhunter.send', 'on', false)")
    conn.execute("update public.messages set status = 'failed', error = %s where id = %s", (error, message))
    conn.execute("select set_config('leadhunter.send', '', false)")


def status(conn, message):
    return conn.execute("select status, error from public.messages where id = %s", (message,)).fetchone()


def suppressed(conn, email):
    row = conn.execute("select reason from public.suppressions where owner_id = %s and email = %s", (OWNER, email)).fetchone()
    return row[0] if row else None


class DeadAddressTest(unittest.TestCase):
    def test_a_suppressed_address_loses_its_drafts_and_queued_emails(self):
        with connect() as conn:
            fx = Fixture(conn)
            lead = fx.business("Bounced Barber")
            draft = fx.message(lead, "dead@bounce.example")
            other = fx.message(fx.business("Other Barber"), "dead@bounce.example", status="approved")
            fine = fx.message(fx.business("Fine Barber"), "fine@fine.example", status="approved")
            conn.execute("insert into public.suppressions (owner_id, email, reason) values (%s, 'dead@bounce.example', 'bounced')", (OWNER,))
            self.assertEqual(status(conn, draft), ("cancelled", "Not sent: the address bounced"))
            self.assertEqual(status(conn, other)[0], "cancelled")
            self.assertEqual(status(conn, fine)[0], "approved", "other addresses are untouched")

    def test_an_email_gmail_refused_puts_its_address_on_the_list_but_our_own_problems_do_not(self):
        with connect() as conn:
            fx = Fixture(conn)
            refused = fx.message(fx.business("Typo Barber"), "nobody@typo.example", status="approved")
            queued = fx.message(fx.business("Typo Barber 2"), "nobody@typo.example", status="approved")
            sending(conn, refused)
            fail(conn, refused, "Gmail HTTP 400: Invalid To header")
            self.assertEqual(suppressed(conn, "nobody@typo.example"), "undeliverable")
            self.assertEqual(status(conn, queued)[0], "cancelled", "the other email to that address is not sent either")
            ours = fx.message(fx.business("Login Barber"), "fine@login.example", status="approved")
            sending(conn, ours)
            fail(conn, ours, "Gmail login expired: reconnect Gmail (token refresh failed)")
            self.assertIsNone(suppressed(conn, "fine@login.example"), "a login problem says nothing about the address")


class NewEmailsFirstTest(unittest.TestCase):
    def test_follow_ups_get_their_share_only_while_new_emails_wait(self):
        with connect() as conn:
            fx = Fixture(conn)
            conn.execute("update public.owner_settings set daily_limit = 10, followup_share = 40 where owner_id = %s", (OWNER,))
            cap = lambda: conn.execute("select public.followup_cap(%s)", (OWNER,)).fetchone()[0]
            self.assertEqual(cap(), 10, "no new email waiting: follow-ups may use the whole limit")
            fx.message(fx.business("Waiting Barber"), "wait@wait.example", status="approved")
            self.assertEqual(cap(), 4, "new emails waiting: 40% of 10")
            for name, steps in (("Followed Barber", (1, 2)), ("Followed Barber 2", (1,))):
                lead = fx.business(name)
                address = name.replace(" ", "").lower() + "@followed.example"
                root = fx.message(lead, address, status="sent")
                for step in steps:
                    fx.message(lead, address, step=step, parent=root, status="sent")
            self.assertEqual(conn.execute("select public.followups_counted(%s)", (OWNER,)).fetchone()[0], 3)
            self.assertEqual(conn.execute("select public.sends_counted(%s)", (OWNER,)).fetchone()[0], 5, "the daily limit still counts everything")


class JobActsAsOwnerTest(unittest.TestCase):
    def test_drafting_picks_each_lead_once_and_sets_aside_those_it_cannot_draft(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            ready = fx.business("Ready Barber")
            no_email = fx.business("No Email Barber")
            conn.execute("update public.businesses set research_at = now() where id in (%s, %s)", (ready, no_email))
            conn.execute("""insert into public.business_contacts (owner_id, business_id, kind, value, source, status)
                values (%s, %s, 'email', 'hello@ready.example', 'listing', 'source_listed')""", (OWNER, ready))
            self.assertEqual(as_job(conn, "select * from public.scheduler_draft_candidates(%s, 5)", (KEY,)), [], "Autopilot off: nothing")
            autopilot(conn)
            rows = as_job(conn, "select business_id, email from public.scheduler_draft_candidates(%s, 5)", (KEY,))
            self.assertEqual(rows, [(ready, "hello@ready.example")])
            self.assertEqual(conn.execute("select autopilot_skip_reason from public.businesses where id = %s", (no_email,)).fetchone()[0],
                             "no email address")
            self.assertEqual(conn.execute("select current_setting('request.jwt.claim.sub', true)").fetchone()[0] or "", "",
                             "acting as the owner lasts only for that one call")
            drafts = json.dumps([{"business_id": str(ready), "email": "hello@ready.example", "subject": "A website", "body": "Hello", "generated_by": "ai"}])
            self.assertEqual(as_job(conn, "select public.scheduler_save_drafts(%s, %s::jsonb)", (KEY, drafts))[0][0], 1)
            self.assertEqual(as_job(conn, "select public.scheduler_save_drafts(%s, %s::jsonb)", (KEY, drafts))[0][0], 0, "never twice")
            self.assertEqual(as_job(conn, "select * from public.scheduler_draft_candidates(%s, 5)", (KEY,)), [], "both leads are done")
            with self.assertRaises(Exception):
                as_job(conn, "select * from public.scheduler_draft_candidates(%s, 5)", ("x" * 64,))

    def test_conversations_are_checked_in_turn_and_news_is_reported_once(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            autopilot(conn)
            replied = fx.message(fx.business("Replied Barber"), "reply@replied.example", status="sent")
            bounced = fx.message(fx.business("Bounced Barber"), "gone@bounced.example", status="sent")
            quiet = fx.message(fx.business("Quiet Barber"), "quiet@quiet.example", status="sent")
            conn.execute("select set_config('leadhunter.send', 'on', false)")
            for index, message in enumerate((replied, bounced, quiet)):
                conn.execute("update public.messages set gmail_thread_id = %s where id = %s", (f"t{index}", message))
            conn.execute("select set_config('leadhunter.send', '', false)")
            first = as_job(conn, "select message_id from public.scheduler_threads_to_check(%s, 2)", (KEY,))
            second = as_job(conn, "select message_id from public.scheduler_threads_to_check(%s, 2)", (KEY,))
            self.assertEqual(len(first), 2)
            self.assertEqual(set(first) | set(second), {(replied,), (bounced,), (quiet,)}, "the next run starts with the one not checked yet")
            results = json.dumps([{"id": str(replied), "state": "replied"}, {"id": str(bounced), "state": "bounced"}])
            news = as_job(conn, "select public.scheduler_record_threads(%s, %s::jsonb, %s)", (KEY, results, ["quiet@quiet.example", "random@x.example"]))[0][0]
            self.assertEqual(news["replied"], ["Replied Barber"])
            self.assertEqual(sorted(news["bounced"]), ["Bounced Barber", "quiet@quiet.example"])
            self.assertIsNone(suppressed(conn, "random@x.example"), "only addresses you emailed")
            self.assertEqual(suppressed(conn, "gone@bounced.example"), "bounced")
            self.assertIsNotNone(conn.execute("select replied_at from public.messages where id = %s", (replied,)).fetchone()[0])
            again = as_job(conn, "select public.scheduler_record_threads(%s, %s::jsonb, %s)", (KEY, results, ["quiet@quiet.example"]))[0][0]
            self.assertEqual(again, {"replied": [], "unsubscribed": [], "bounced": []}, "each piece of news once")
            self.assertEqual(as_job(conn, "select message_id from public.scheduler_threads_to_check(%s, 5)", (KEY,)), [],
                             "replied and bounced conversations are not checked again")

    def test_finding_saves_new_businesses_with_their_evidence_and_queues_research(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-test', 'Test', 'active', 2, 'ODbL', 'OSM', 'https://x.example') returning id""").fetchone()[0]
            for name, email, web in (("Fresh Cafe", "fresh@cafe.example", "no_site_found"), ("Site Cafe", "site@cafe.example", "owned")):
                conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name,
                    address, email, website_status, observed_at, web_status, web_checked_at)
                    values (%s, 'osm_extract', %s, 'https://www.openstreetmap.org/node/1', %s, %s, 'cafe', 'US', 'Dover', '', %s, 'unknown', now(),
                    %s, now())""", (dataset, name, hashlib.sha256(name.encode()).hexdigest(), name, email, web))
            self.assertIsNone(as_job(conn, "select public.scheduler_places_to_save(%s, 10)", (KEY,))[0][0], "Autopilot off: nothing")
            autopilot(conn)
            found = as_job(conn, "select public.scheduler_places_to_save(%s, 10)", (KEY,))[0][0]
            self.assertEqual([place["name"] for place in found["places"]], ["Fresh Cafe"], "only prospects with an email")
            place = found["places"][0]
            record = {"identity": place["identity"], "name": place["name"], "country": "US", "region": "Delaware", "city": "Dover", "category": "cafe",
                      "address": "", "website": "", "email": place["email"], "phone": "", "website_status": "unknown",
                      "source_url": place["source_url"], "source_id": place["source_id"], "observation": "f" * 64}
            groups = json.dumps([{"records": [record], "total_scanned": 1, "invalid_rows": 0, "excluded_rows": 0,
                                  "source_license": "OSM — ODbL", "provider_name": "osm_extract"}])
            saved = as_job(conn, "select public.scheduler_save_places(%s, %s::jsonb)", (KEY, groups))[0][0]
            self.assertEqual(saved["jobs"][0]["imported"], 1)
            lead = saved["leads"][0]["id"]
            contacts = json.dumps([{"business_id": lead, "kind": "email", "value": "fresh@cafe.example", "source": "listing", "source_url": None}])
            changes = json.dumps([{"id": lead, "verdict": "no_website_found", "url": None, "checked_at": None, "closed": False,
                                   "research_at": None, "research_status": None}])
            queued = as_job(conn, "select public.scheduler_save_evidence(%s, %s::jsonb, %s::jsonb, '[]'::jsonb, %s)",
                            (KEY, changes, contacts, [place["identity"]]))[0][0]
            self.assertEqual(queued, 1, "queued for deep research")
            row = conn.execute("""select b.website_verdict, b.research_requested_at is not null, (select count(*) from public.business_contacts c
                where c.business_id = b.id) from public.businesses b where b.id = %s""", (lead,)).fetchone()
            self.assertEqual(row, ("no_website_found", True, 1))
            again = as_job(conn, "select public.scheduler_places_to_save(%s, 10)", (KEY,))[0][0]
            self.assertEqual(again["places"], [], "a saved business is not found again")

    def test_saving_evidence_checks_only_the_new_leads_and_queues_research_first(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            autopilot(conn)
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-test', 'Test', 'active', 2, 'ODbL', 'OSM', 'https://x.example') returning id""").fetchone()[0]
            leads = {}
            for name in ("Old Cafe", "New Cafe"):
                identity = hashlib.sha256(name.encode()).hexdigest()
                conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name,
                    address, email, website_status, observed_at, web_status, web_checked_at)
                    values (%s, 'osm_extract', %s, 'https://www.openstreetmap.org/node/1', %s, %s, 'cafe', 'US', 'Dover', '', %s, 'unknown', now(),
                    'no_site_found', now())""", (dataset, name, identity, name, name.split()[0].lower() + "@cafe.example"))
                leads[name] = conn.execute("""insert into public.businesses (owner_id, identity, name, country, region, city, category, address, website_status)
                    values (%s, %s, %s, 'US', 'Delaware', 'Dover', 'cafe', '', 'unknown') returning id""", (OWNER, identity, name)).fetchone()[0]
            queued = as_job(conn, "select public.scheduler_save_evidence(%s, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, %s)",
                            (KEY, [hashlib.sha256(b"New Cafe").hexdigest()]))[0][0]
            self.assertEqual(queued, 1)
            verdicts = dict(conn.execute("select name, website_verdict from public.businesses where owner_id = %s", (OWNER,)).fetchall())
            self.assertEqual(verdicts, {"Old Cafe": "unchecked", "New Cafe": "no_website_found"}, "only the new lead's evidence")
            # The full sweep (the nightly check, Save selected as leads) still covers every lead.
            as_owner(conn)
            conn.execute("select public.repair_lead_evidence()")
            as_owner(conn, False)
            self.assertEqual(conn.execute("select website_verdict from public.businesses where id = %s", (leads["Old Cafe"],)).fetchone()[0],
                             "no_website_found")

    def test_map_details_reach_the_lead_and_the_draft_step(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            autopilot(conn)
            conn.execute("delete from public.places; delete from public.place_checks; delete from public.datasets")
            dataset = conn.execute("""insert into public.datasets (source, region, region_name, status, record_count, license, attribution, source_url)
                values ('osm_extract', 'us-test', 'Test', 'active', 1, 'ODbL', 'OSM', 'https://x.example') returning id""").fetchone()[0]
            identity = hashlib.sha256(b"Barber").hexdigest()
            lead = fx.business("Barber")
            conn.execute("""insert into public.places (dataset_id, source, source_id, source_url, identity, name, category, country, city_name,
                address, email, website_status, observed_at, web_status, web_checked_at, details)
                values (%s, 'osm_extract', 'n1', 'https://www.openstreetmap.org/node/1', %s, 'Barber', 'barber', 'US', 'Dallas', '', 'cut@barber.example',
                'unknown', now(), 'no_site_found', now(), '{"hours": true}')""", (dataset, identity))
            as_job(conn, "select public.scheduler_save_evidence(%s, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, %s)", (KEY, [identity]))
            self.assertEqual(conn.execute("select details from public.businesses where id = %s", (lead,)).fetchone()[0], {"hours": True})
            conn.execute("update public.businesses set research_at = now() where id = %s", (lead,))
            conn.execute("""insert into public.business_contacts (owner_id, business_id, kind, value, source, status)
                values (%s, %s, 'email', 'cut@barber.example', 'listing', 'source_listed') on conflict do nothing""", (OWNER, lead))
            rows = as_job(conn, "select business_id, details from public.scheduler_draft_candidates(%s, 5)", (KEY,))
            self.assertIn((lead, {"hours": True}), rows)

    def test_every_unsubscribe_counts_as_a_reply_and_inbox_replies_are_matched(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            autopilot(conn)
            quiet, stopper, writer = fx.business("Quiet Cafe"), fx.business("Stopper Cafe"), fx.business("Writer Cafe")
            ids = {}
            for lead, email, thread in ((quiet, "q@quiet.example", "t-q"), (stopper, "stop@stopper.example", "t-s"), (writer, "w@writer.example", "t-w")):
                m = fx.message(lead, email, status="sent", sent_at="2026-12-20")
                conn.execute("select set_config('leadhunter.send', 'on', false)")
                conn.execute("update public.messages set gmail_thread_id = %s where id = %s", (thread, m))
                conn.execute("select set_config('leadhunter.send', '', false)")
                conn.execute("update public.businesses set stage = 'contacted' where id = %s", (lead,))
                ids[email] = m
            # The inbox search notices an unsubscribe: the address is blocked AND the reply is counted.
            self.assertTrue(as_job(conn, "select public.scheduler_stop_emailing(%s, %s)", (KEY, "stop@stopper.example"))[0][0])
            row = conn.execute("select m.replied_at is not null, b.stage, b.review_status from public.messages m join public.businesses b on b.id = m.business_id where m.id = %s",
                               (ids["stop@stopper.example"],)).fetchone()
            self.assertEqual(row, (True, "replied", "do_not_contact"))
            self.assertEqual(conn.execute("select count(*) from public.lead_events where business_id = %s and kind = 'reply'", (stopper,)).fetchone()[0], 1)
            # Inbox emails are matched by conversation or by the address written to; answered ones are not returned again.
            found = as_job(conn, "select id from public.scheduler_messages_for(%s, %s, %s)", (KEY, ["t-q", "other"], ["w@writer.example", "stop@stopper.example"]))
            self.assertEqual(sorted(str(r[0]) for r in found), sorted([str(ids["q@quiet.example"]), str(ids["w@writer.example"])]))
            with self.assertRaises(Exception):
                as_job(conn, "select * from public.scheduler_messages_for(%s, %s, %s)", ("x" * 64, ["t-q"], []))

    def test_leads_never_queued_for_research_are_queued_by_the_draft_step(self):
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            autopilot(conn)
            missed, fresh, researched = fx.business("Missed Barber"), fx.business("Fresh Barber"), fx.business("Researched Barber")
            conn.execute("update public.businesses set discovered_at = now() - interval '2 hours', research_requested_at = null, research_at = null where id = %s", (missed,))
            conn.execute("update public.businesses set discovered_at = now(), research_requested_at = null, research_at = null where id = %s", (fresh,))
            conn.execute("update public.businesses set discovered_at = now() - interval '2 hours', research_at = now() where id = %s", (researched,))
            as_job(conn, "select * from public.scheduler_draft_candidates(%s, 5)", (KEY,))
            queued = dict(conn.execute("select name, research_requested_at is not null from public.businesses where owner_id = %s", (OWNER,)).fetchall())
            self.assertTrue(queued["Missed Barber"], "a lead missed earlier is queued")
            self.assertFalse(queued["Fresh Barber"], "a lead saved minutes ago is left to the step that saved it")

    def test_due_follow_ups_are_handed_to_the_job(self):
        # Regression: this call failed on every run ("argument of LIMIT must not contain variables"), so none were sent.
        with connect() as conn:
            fx = Fixture(conn)
            register(conn)
            fx.enable()
            conn.execute("update public.owner_settings set followups_sending = 'live', per_run_limit = 5 where owner_id = %s", (OWNER,))
            lead = fx.business("Due Barber")
            root = fx.message(lead, "due@due.example", status="sent", sent_at=dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=8))
            message = fx.message(lead, "due@due.example", step=1, parent=root, status="approved")
            conn.execute("delete from public.followups where root_message_id = %s", (root,))
            conn.execute("""insert into public.followups (owner_id, business_id, root_message_id, step, counted_from, window_start, window_end, status, message_id)
                values (%s, %s, %s, 1, now() - interval '8 days', now() - interval '1 hour', now() + interval '3 hours', 'approved', %s)""",
                         (OWNER, lead, root, message))
            due = as_job(conn, "select message_id from public.scheduler_followups_due(%s, 30)", (KEY,))
            self.assertEqual(due, [(message,)])

    def test_alerts_and_the_daily_summary_are_sent_once(self):
        with connect() as conn:
            Fixture(conn)
            register(conn)
            autopilot(conn)
            once = lambda: as_job(conn, "select public.scheduler_alert_once(%s, 'gmail login', 6)", (KEY,))[0][0]
            self.assertEqual((once(), once()), (True, False))
            summary = as_job(conn, "select public.scheduler_autopilot_summary(%s)", (KEY,))[0][0]
            self.assertIn("first_sent", summary)
            self.assertIsNone(as_job(conn, "select public.scheduler_autopilot_summary(%s)", (KEY,))[0][0])
            autopilot(conn, False)
            settings = conn.execute("select autopilot, auto_approve, auto_send from public.owner_settings where owner_id = %s", (OWNER,)).fetchone()
            self.assertEqual(settings, (False, False, False))


if __name__ == "__main__":
    unittest.main()
