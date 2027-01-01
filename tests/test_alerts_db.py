"""Alert RPC contracts and an opt-in peak-volume benchmark on disposable Postgres."""
import base64
import hashlib
import json

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import os
import struct
from pathlib import Path
import subprocess
from time import perf_counter
import unittest
from uuid import UUID, uuid4

import psycopg
from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[1]
TEST_URL = os.environ.get("TEST_DATABASE_URL")
WORKER = UUID(int=10)
A = UUID(int=101)
B = UUID(int=102)
ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc"
PAYLOAD = Jsonb([{"target": "discord", "payload": {"content": "One alert"}}])


@unittest.skipUnless(TEST_URL, "set TEST_DATABASE_URL to run Postgres tests")
class AlertsDatabaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert TEST_URL
        with psycopg.connect(TEST_URL, autocommit=True) as conn:
            conn.execute("drop schema if exists public cascade; create schema public; drop schema if exists auth cascade")
            conn.execute("drop role if exists anon, authenticated, service_role")
            conn.execute((ROOT / "supabase/tests/local_auth_stub.sql").read_bytes())
            for migration in sorted((ROOT / "supabase/migrations").glob("*.sql")):
                conn.execute(migration.read_bytes())

    def setUp(self):
        assert TEST_URL
        self.conn = psycopg.connect(TEST_URL, autocommit=True)
        self.addCleanup(self.conn.close)
        self.conn.execute("delete from auth.users; delete from public.jobs; delete from public.alert_ledger_keys; "
                          "delete from public.alert_discord_interactions; refresh materialized view public.feed_jobs_snapshot")
        self.conn.execute("update public.alert_control set sends_enabled = true, max_sends = 100, allowlist = null")
        for user, discord_id in ((A, "1001"), (B, "1002")):
            self.conn.execute("insert into auth.users (id) values (%s)", (user,))
            self.conn.execute(
                "insert into auth.identities (user_id, provider, provider_id) values (%s, 'discord', %s)",
                (user, discord_id),
            )
        self.conn.execute("update public.user_preferences set roles = array['Intern']")

    def rpc(self, name, *args, role="alert_sender", caller=A, conn=None):
        conn = self.conn if conn is None else conn
        placeholders = ",".join(["%s"] * len(args))
        with conn.transaction():
            conn.execute(f"set local role {role}".encode())
            conn.execute("select set_config('request.jwt.claim.sub', %s, true)", (str(caller),))
            result = conn.execute(f"select public.{name}({placeholders})".encode(), args).fetchone()
            assert result is not None
            return result[0]

    def channel(self, enabled: bool | None = True, channel="discord", caller=A, frequency="instant", quiet=(0, 0)):
        state = next(row for row in self.settings(caller)["channels"] if row["channel"] == channel)
        return self.rpc("set_alert_channel", caller, channel, enabled, frequency, "matches", "UTC", 9,
                        *quiet, state["consentRevision"], role="authenticated", caller=caller)

    def press(self, action, interaction, account: UUID | None = A, discord="1001"):
        """A button in a DM sent for `account`, pressed by a Discord user."""
        ref = hashlib.sha256(str(account).encode()).hexdigest()[:32] if account else None
        return self.rpc("alert_discord_action", discord, action, interaction, ref, role="service_role")

    def relink(self, discord, caller=A):
        self.conn.execute("update public.profiles set discord_user_id = %s where user_id = %s", (discord, caller))

    def device(self, caller=A, endpoint=ENDPOINT, key="test-key"):
        return self.rpc("add_alert_device", caller, endpoint, key, "test-auth", "test phone",
                        role="authenticated", caller=caller)

    def settings(self, caller=A):
        return self.rpc("get_alert_settings", caller, role="authenticated", caller=caller)

    def feed_row(self, *ids):
        """Refresh the published list, which groups copies of one posting."""
        self.conn.execute("refresh materialized view public.feed_jobs_snapshot")
        groups = self.conn.execute("select member_identities from public.feed_jobs_snapshot").fetchall()
        self.assertIn(sorted(ids), [sorted(members) for (members,) in groups])

    def activate(self, caller=A):
        self.channel(caller=caller)
        claim = self.claim()["claims"][0]
        self.assertEqual(claim["kind"], "confirm")
        delivery = self.batch(claim, [], caller=caller)
        # The Discord adapter gates DM-channel preflight and message transmission.
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))

    def claim(self, worker=WORKER):
        return self.rpc("alert_claim", worker, 100)

    def batch(self, claim, ids, caller=A, deliveries=PAYLOAD, worker=WORKER):
        result = self.rpc("alert_create_batch", worker, caller, claim["channel"], claim["kind"], ids,
                          datetime.fromisoformat(claim["through"]), deliveries)
        return result[0]["deliveryId"] if result else None

    def job(self, id_, *, identity=None, at=None, suppressed=False, title=None,
            source="greenhouse", url=None, company="Acme", location="Remote"):
        self.conn.execute("""
          insert into public.jobs (id, identity, company, title, location, url, source, first_seen, alert_suppressed)
          values (%s, %s, %s, %s, %s, %s, %s, coalesce(%s, clock_timestamp()), %s)
        """, (id_, identity or id_, company, title or id_, location,
              url or f"https://example.test/{id_}", source, at, suppressed))

    def candidates(self, all_claims):
        return [all_claims["jobs"][item["job"]]["identity"]
                for claim in all_claims["claims"] for item in claim["candidates"]]

    def test_new_grad_jobs_cannot_be_claimed_or_used_for_a_batch(self):
        self.activate()
        self.conn.execute("update public.alert_settings set next_due_at = now(), cursor_at = now()")
        self.job("graduate", title="New Grad Software Engineer", source="simplify_new_grad")
        self.conn.execute("update public.jobs set kind = 'new_grad' where id = 'graduate'")
        self.job("internship", title="Software Intern")
        claim = self.claim()
        self.assertEqual(self.candidates(claim), ["internship"])
        self.assertIsNone(self.batch(claim["claims"][0], ["graduate"]))

    def test_queued_dm_failure_requires_lease_and_counts_attempt_and_delay(self):
        self.channel()
        delivery = self.batch(self.claim()["claims"][0], [])
        detail = Jsonb({"openFailed": True, "retryAfterSeconds": 120})
        self.rpc("alert_finish", uuid4(), delivery, "retry", detail)
        self.assertEqual(self.conn.execute("select attempts from public.alert_deliveries").fetchone(), (0,))
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery, True))
        self.rpc("alert_finish", WORKER, delivery, "retry", detail)
        self.assertEqual(self.conn.execute("""
          select state, attempts, due_at > now() + interval '1 minute', send_started_at
          from public.alert_deliveries
        """).fetchone(), ("queued", 1, True, None))
        self.assertEqual(self.rpc("alert_retries", uuid4(), 100), [])

    def test_no_saved_dm_destination(self):
        self.channel()
        self.assertNotIn("dmChannelId", self.claim()["claims"][0])
        self.assertEqual(self.conn.execute("""
          select to_regprocedure('public.alert_set_dm_channel(uuid,uuid,text)'),
                 exists (select from pg_attribute where attrelid = 'public.alert_settings'::regclass
                         and attname = 'dm_channel_id' and not attisdropped)
        """).fetchone(), (None, False))

    def test_group_members_stay_in_ledger_after_a_split(self):
        self.activate()
        board, copy = "greenhouse:acme:42", "jobright:9"
        self.job(board, title="Software Intern", location="Austin, TX")
        self.job(copy, title="Software Intern", location="Austin, Texas", source="jobright")
        self.feed_row(board, copy)
        result = self.claim()
        self.assertCountEqual(self.candidates(result), [board, copy])
        delivery = self.batch(result["claims"][0], [board])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.conn.execute("delete from public.jobs where id = %s", (board,))
        self.feed_row(copy)
        self.make_due()
        self.assertEqual(self.candidates(self.claim()), [])

    def test_consent_uses_the_oldest_sighting_in_the_group(self):
        board, copy = "greenhouse:acme:42", "jobright:9"
        self.job(board, title="Software Intern", location="Austin, TX", suppressed=True)
        self.activate()
        self.job(copy, title="Software Intern", location="Austin, Texas", source="jobright")
        self.feed_row(board, copy)
        self.assertEqual(self.candidates(self.claim()), [])

    def phone_delivery(self, *, another=False):
        phone = self.device()
        if another:
            self.device(endpoint=ENDPOINT + "-other")
        self.channel(channel="phone")
        self.job("phone-job")
        self.make_due()
        delivery = self.batch(self.claim()["claims"][0], ["phone-job"],
                              deliveries=Jsonb([{"target": str(phone), "payload": {"title": "One alert"}}]))
        return phone, delivery

    def test_rotated_phone_rejects_stale_send_and_survives_stale_410(self):
        phone, delivery = self.phone_delivery()
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery, False, ENDPOINT))
        self.assertTrue(self.rpc("replace_alert_device", A, hashlib.sha256(ENDPOINT.encode()).hexdigest(),
                                 ENDPOINT + "-new", "test-key", "test-auth", role="authenticated"))
        self.rpc("alert_finish", WORKER, delivery, "device_gone", Jsonb({}))
        self.assertEqual(self.conn.execute("select id, endpoint from public.alert_devices").fetchone(),
                         (phone, ENDPOINT + "-new"))
        self.assertEqual(self.settings()["channels"][1]["status"], "active")
        self.job("new-phone-job")
        self.make_due()
        next_delivery = self.batch(self.claim()["claims"][0], ["new-phone-job"],
                                   deliveries=Jsonb([{"target": str(phone), "payload": {"title": "Alert"}}]))
        self.assertFalse(self.rpc("alert_begin_send", WORKER, next_delivery, False, ENDPOINT))
        self.assertTrue(self.rpc("alert_begin_send", WORKER, next_delivery, False, ENDPOINT + "-new"))

    def test_removed_phone_429_does_not_block_later_batches(self):
        phone, delivery = self.phone_delivery(another=True)
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery, False, ENDPOINT))
        self.rpc("remove_alert_device", A, phone, role="authenticated")
        self.rpc("alert_finish", WORKER, delivery, "retry", Jsonb({"retryAfterSeconds": 900}))
        self.assertEqual(self.conn.execute("select state, payload from public.alert_deliveries").fetchone(),
                         ("cancelled", None))
        self.job("another-job")
        self.make_due()
        self.assertEqual(self.candidates(self.claim()), ["another-job"])

    def test_signed_discord_action_id_cannot_stop_fresh_consent(self):
        self.activate()
        interaction = "123456789"
        self.press("stop", interaction)
        self.activate()
        self.assertEqual(self.press("stop", interaction), "duplicate")
        self.assertEqual(self.settings()["channels"][0]["status"], "active")
        self.conn.execute("update public.alert_discord_interactions set created_at = now() - interval '3 days'")
        self.rpc("alert_tick_begin", WORKER)
        self.assertEqual(self.conn.execute("select count(*) from public.alert_discord_interactions").fetchone(), (0,))

    def test_an_old_page_cannot_turn_on_alerts_for_a_newly_linked_discord(self):
        for earlier in ("never on", "turned off"):
            with self.subTest(earlier):
                if earlier == "turned off":
                    self.activate()
                    self.channel(False)
                shown = self.settings()["channels"][0]["consentRevision"]
                self.relink(None)
                self.relink("2001")
                with self.assertRaisesRegex(psycopg.errors.InvalidParameterValue, "alert_consent_changed"):
                    self.rpc("set_alert_channel", A, "discord", True, "instant", "matches", "UTC", 9, 0, 0,
                             shown, role="authenticated")
                self.assertEqual(self.settings()["channels"][0]["status"], "off")
                self.channel()  # A page that shows the new link can.
                self.assertEqual(self.conn.execute("select discord_user_id from public.alert_settings").fetchone(), ("2001",))
                self.channel(False)
                self.relink("1001")

    def test_a_button_only_acts_on_the_account_its_message_was_for(self):
        self.activate()
        self.relink(None)
        self.conn.execute("update public.profiles set discord_user_id = null where user_id = %s", (B,))
        self.relink("1001", B)
        self.activate(B)
        for number, action in enumerate(("stop", "pause_week")):
            self.assertEqual(self.press(action, f"12345{number}", account=A), "other_account")
            self.assertEqual(self.press(action, f"22345{number}", account=None), "other_account")
        self.assertEqual(self.settings(B)["channels"][0]["status"], "active")
        self.assertEqual(self.press("stop", "323456", account=B), "off")

    def test_phone_problem_is_remembered_until_a_phone_alert_works(self):
        def end(**summary):
            self.rpc("alert_tick_end", WORKER, Jsonb(summary))
            row = self.conn.execute("select last_summary->>'error' from public.alert_control").fetchone()
            assert row
            return row[0]
        self.device()
        self.channel(channel="phone")
        self.assertEqual(end(error="phone_key_invalid"), "phone_key_invalid")
        self.assertIsNone(end(sent=1))
        self.assertEqual(end(error="phone_rejected"), "phone_rejected")
        self.assertEqual(end(sent=3), "phone_rejected", "Discord working says nothing about phones")
        self.assertEqual(end(error="tick_failed"), "tick_failed")
        self.assertEqual(end(error="phone_rejected"), "phone_rejected")
        self.assertIsNone(end(phoneSent=1))
        self.assertEqual(end(error="phone_rejected"), "phone_rejected")
        self.channel(False, channel="phone")
        self.assertIsNone(end(), "nobody has phone alerts on any more")
        self.assertIsNone(end(error="private text"))

    def test_off_stop_and_pause_reject_an_earlier_enable_revision(self):
        self.activate()
        for action in ("pause_week", "stop", "off"):
            with self.subTest(action=action):
                revision = self.settings()["channels"][0].get("consentRevision", 0)
                if action == "off":
                    self.channel(False)
                else:
                    self.press(action, "12345" + str(revision))
                with self.assertRaisesRegex(psycopg.errors.InvalidParameterValue, "alert_consent_changed"):
                    self.rpc("set_alert_channel", A, "discord", True, "instant", "matches", "UTC", 9, 0, 0,
                             revision, role="authenticated")
                self.activate()

    def test_consent_cutoff_including_off_and_on_again(self):
        self.job("before")
        self.activate()
        self.job("after")
        self.assertEqual(self.candidates(self.claim()), ["after"])
        self.channel(False)
        self.job("while-off")
        self.activate()
        self.job("after-again")
        self.job("another-copy-of-before", identity="before", source="jobright")
        self.assertEqual(self.candidates(self.claim()), ["after-again"])

    def test_global_switch_checked_after_batch_creation(self):
        self.activate()
        self.job("queued")
        delivery = self.batch(self.claim()["claims"][0], ["queued"])
        self.rpc("alert_global_pause", WORKER, "token_invalid")
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery))
        self.assertFalse(self.rpc("alert_tick_begin", WORKER)["sendsEnabled"])

    def test_two_workers_cannot_claim_the_same_channel(self):
        self.activate()
        self.job("available")
        assert TEST_URL
        with psycopg.connect(TEST_URL) as first:
            first.execute("set local role alert_sender")
            held = first.execute("select public.alert_claim(%s, 1)", (WORKER,)).fetchone()
            assert held is not None
            self.assertEqual(len(held[0]["claims"]), 1)
            with ThreadPoolExecutor() as pool:
                result = pool.submit(self.claim, uuid4()).result(timeout=3)
            self.assertEqual(result["claims"], [])

    def test_expired_lease_and_off_between_claim_and_send(self):
        self.activate()
        self.job("first")
        claim = self.claim()["claims"][0]
        delivery = self.batch(claim, ["first"])
        self.conn.execute("update public.alert_settings set lease_until = now() - interval '1 second'")
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery))
        new_worker = uuid4()
        self.rpc("alert_tick_begin", new_worker)
        retry = self.rpc("alert_retries", new_worker, 10)
        self.assertEqual([item["kind"] for item in retry], ["jobs"])
        self.assertEqual([row["deliveryId"] for row in retry], [delivery])
        self.channel(False)
        self.assertFalse(self.rpc("alert_begin_send", new_worker, delivery))

    def test_quiet_hours_and_dst_slots(self):
        # Both transitions, including Lord Howe's half-hour shift, and Kolkata's stable offset.
        zones = {
            "America/Los_Angeles": [
                ("2027-03-14T09:59:00+00:00", "2027-03-14T10:00:00+00:00"),
                ("2027-11-07T08:59:00+00:00", "2027-11-07T10:00:00+00:00"),
            ],
            "Asia/Kolkata": [
                ("2027-03-13T20:29:00+00:00", "2027-03-13T20:30:00+00:00"),
                ("2027-11-06T20:29:00+00:00", "2027-11-06T20:30:00+00:00"),
            ],
            "Australia/Lord_Howe": [
                ("2027-10-02T15:29:00+00:00", "2027-10-02T15:30:00+00:00"),
                ("2027-04-03T14:59:00+00:00", "2027-04-03T15:30:00+00:00"),
            ],
        }
        for zone, dates in zones.items():
            for before, expected in dates:
                with self.subTest(zone=zone, before=before):
                    before_at, expected_at = map(datetime.fromisoformat, (before, expected))
                    row = self.conn.execute("""
                      select public.alert_next_due(%s, 'daily', %s, 2),
                             public.alert_is_quiet(%s, %s, 22, 8),
                             public.alert_is_quiet(%s, %s, 22, 8),
                             public.alert_is_quiet(%s, %s, 22, 8),
                             public.alert_is_quiet(%s, %s, 22, 8)
                    """, (before_at, zone, before_at, zone, expected_at, zone,
                          expected_at - timedelta(hours=3, minutes=30), zone,
                          expected_at + timedelta(hours=7), zone)).fetchone()
                    self.assertEqual(row, (expected_at, True, True, True, False))
                    next_day = self.conn.execute("select public.alert_next_due(%s, 'daily', %s, 2)",
                                                 (expected_at, zone)).fetchone()
                    assert next_day is not None
                    self.assertGreater(next_day[0] - expected_at, timedelta(hours=22))

    def test_one_digest_after_three_day_outage(self):
        self.activate()
        self.conn.execute("""
          update public.alert_settings set consented_at = now() - interval '4 days',
            cursor_at = now() - interval '3 days', next_due_at = now() - interval '3 days', frequency = 'daily'
        """)
        for days in (1, 2, 3):
            self.job(f"day-{days}", at=datetime.now(timezone.utc) - timedelta(days=days, minutes=-2))
        result = self.claim()
        self.assertCountEqual(self.candidates(result), ["day-1", "day-2", "day-3"])
        delivery = self.batch(result["claims"][0], self.candidates(result))
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.assertEqual(self.claim()["claims"], [])
        self.assertEqual(self.conn.execute("select next_due_at > now() from public.alert_settings").fetchone(), (True,))

    def test_changed_identity_source_and_url_still_dedupe_and_jobs_can_be_deleted(self):
        self.activate()
        self.job("initial", title="Software Intern")
        result = self.claim()
        delivery = self.batch(result["claims"][0], ["initial"])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.conn.execute("delete from public.jobs where id = 'initial'")
        self.job("different-id", identity="different-identity", source="simplify", url="https://new.test/1",
                 title=" software  INTERN ", company="ACME", location=" remote ")
        self.job("same-identity", identity="initial", source="vanshb03", title="New displayed title")
        self.assertEqual(self.claim()["claims"], [])

    def test_suppressed_jobs_are_excluded_and_empty_claim_advances_cursor(self):
        self.activate()
        self.job("aged", suppressed=True)
        self.job("burst", suppressed=True)
        self.assertEqual(self.claim(), {"jobs": [], "claims": [], "due": 1})
        self.assertEqual(self.conn.execute("""
            select cursor_at > (select max(first_seen) from public.jobs) from public.alert_settings
        """).fetchone(), (True,))

    def test_account_deleted_mid_send(self):
        self.activate()
        self.job("delete-me")
        claim = self.claim()["claims"][0]
        delivery = self.batch(claim, ["delete-me"])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.conn.execute("delete from auth.users where id = %s", (A,))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery))
        for table in ("alert_settings", "alert_ledger", "alert_batches", "alert_deliveries"):
            self.assertEqual(self.conn.execute(f"select count(*) from public.{table}").fetchone(), (0,))

    def test_device_moves_accounts_and_old_delivery_is_refused(self):
        device = self.device()
        self.channel(channel="phone")
        self.job("device-job")
        result = self.claim()
        delivery = self.batch(result["claims"][0], ["device-job"], deliveries=Jsonb([
            {"target": str(device), "payload": {"title": "Phone alert"}},
        ]))
        self.assertEqual(self.device(caller=B), device)
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery))
        self.assertEqual(self.settings()["devices"], [])
        state = self.settings(B)
        self.assertEqual(state["devices"][0]["id"], str(device))
        self.assertEqual(self.conn.execute("select status, paused_reason from public.alert_settings where user_id = %s",
                                           (A,)).fetchone(), ("paused", "no_devices"))
        self.rpc("remove_alert_device", A, device, role="authenticated")
        self.assertEqual(len(self.settings(B)["devices"]), 1)

    def test_an_endpoint_moves_only_with_the_same_browser_keys(self):
        device = self.device()
        self.channel(channel="phone")
        with self.assertRaisesRegex(psycopg.errors.InvalidParameterValue, "alert_device_conflict"):
            self.device(caller=B, key="guessed-key")
        self.assertEqual(self.settings()["devices"][0]["id"], str(device))
        self.assertEqual(self.conn.execute("select status from public.alert_settings where user_id = %s and channel = 'phone'",
                                           (A,)).fetchone(), ("active",))

    def test_replacing_a_phone_address_is_one_step_and_never_restores_a_removed_phone(self):
        def replace(old, new, key="new-key", caller=A):
            return self.rpc("replace_alert_device", caller, hashlib.sha256(old.encode()).hexdigest(), new, key, "new-auth",
                            role="authenticated", caller=caller)
        device = self.device()
        moved = ENDPOINT + "-rotated"
        self.assertFalse(replace(ENDPOINT, moved, caller=B))
        self.assertTrue(replace(ENDPOINT, moved))
        self.assertEqual([(row["id"], row["label"]) for row in self.settings()["devices"]], [(str(device), "test phone")])
        self.assertTrue(replace(moved, moved, key="newer-key"))
        self.assertEqual(self.conn.execute("select endpoint, p256dh from public.alert_devices").fetchall(), [(moved, "newer-key")])
        # The page can register the new address before the background replacement arrives.
        newer = self.device(endpoint=ENDPOINT + "-newer")
        self.assertTrue(replace(moved, ENDPOINT + "-newer"))
        self.assertEqual([row["id"] for row in self.settings()["devices"]], [str(newer)])
        self.rpc("remove_alert_device", A, newer, role="authenticated")
        self.assertFalse(replace(ENDPOINT + "-newer", moved))
        self.assertEqual(self.settings()["devices"], [])
        with self.assertRaises(psycopg.errors.InvalidParameterValue):
            replace(moved, "https://127.0.0.1/1")

    def test_a_page_opened_for_another_account_changes_nothing(self):
        device = self.device()
        calls = (("get_alert_settings",), ("set_alert_channel", "phone", True, "instant", "matches", "UTC", 9, 0, 0),
                 ("add_alert_device", ENDPOINT + "2", "k", "a", "x"), ("replace_alert_device", "00", ENDPOINT, "k", "a"),
                 ("remove_alert_device", device), ("request_alert_test", "phone"))
        for name, *args in calls:
            for page_user in (A, None):
                with self.subTest(name=name, page_user=page_user), \
                        self.assertRaisesRegex(psycopg.errors.InsufficientPrivilege, "alert_account_changed"):
                    self.rpc(name, page_user, *args, role="authenticated", caller=B)
        self.assertEqual(self.conn.execute("select user_id from public.alert_devices").fetchall(), [(A,)])
        self.assertEqual(self.conn.execute("select count(*) from public.alert_settings where user_id = %s", (B,)).fetchone(), (0,))

    def test_schedule_edits_never_turn_alerts_back_on(self):
        self.activate()
        consent = self.conn.execute("select consented_at from public.alert_settings").fetchone()
        for action, expected in (("pause_week", "paused"), ("stop", "off")):
            with self.subTest(action=action):
                self.press(action, str(uuid4().int)[:20])
                before = self.conn.execute("select status, paused_reason, paused_until, consented_at, cursor_at from public.alert_settings").fetchone()
                state = self.channel(None, frequency="hourly", quiet=(1, 2))["channels"][0]
                self.assertEqual((state["status"], state["frequency"], state["quietStart"]), (expected, "hourly", 1))
                self.assertEqual(self.conn.execute(
                    "select status, paused_reason, paused_until, consented_at, cursor_at from public.alert_settings").fetchone(), before)
        self.activate()
        self.assertNotEqual(self.conn.execute("select consented_at from public.alert_settings").fetchone(), consent)
        state = self.channel(None, frequency="daily")["channels"][0]
        self.assertEqual((state["status"], state["frequency"]), ("active", "daily"))
        self.assertEqual(self.conn.execute("select next_due_at > now() from public.alert_settings").fetchone(), (True,))

    def test_copies_of_one_posting_alert_once(self):
        self.activate()
        # One link, two spellings of the title and place, so neither identity nor role keys agree.
        url = "https://boards.greenhouse.io/acme/jobs/42"
        self.job("greenhouse:acme:42", title="Software Intern", url=url, location="Austin, TX")
        self.job("jobright:9", title="Software Intern", url="https://jobright.ai/jobs/info/9", source="jobright",
                 location="Austin, Texas")
        self.feed_row("greenhouse:acme:42", "jobright:9")
        result = self.claim()
        self.assertCountEqual(self.candidates(result), ["greenhouse:acme:42", "jobright:9"])
        delivery = self.batch(result["claims"][0], self.candidates(result)[:1])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.job("later")
        self.make_due()
        self.assertEqual(self.candidates(self.claim()), ["later"])

    def test_a_retitled_copy_of_a_reposted_role_does_not_alert_again(self):
        self.activate()
        # One role posted twice, and another list's copy of one posting under a different title.
        self.job("vanshb03:3", identity="workday:acme:1", title="Product Intern, Enterprise Security", source="vanshb03")
        self.job("simplify:1", identity="workday:acme:1", title="Product Intern - Security", source="simplify")
        self.job("simplify:2", identity="workday:acme:2", title="Product Intern - Security", source="simplify")
        self.feed_row("workday:acme:1")
        sent = []
        for _ in range(2):
            result = self.claim()
            sent.append(self.candidates(result))
            if result["claims"]:
                delivery = self.batch(result["claims"][0], sent[-1][:1])
                self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
                self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
            self.make_due()
        self.assertEqual(sent, [["workday:acme:2", "workday:acme:1", "workday:acme:1"], []])

    def test_opening_a_dm_checks_without_marking_the_message(self):
        self.activate()
        self.job("queued")
        delivery = self.batch(self.claim()["claims"][0], ["queued"])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery, True))
        self.assertEqual(self.conn.execute("select state, attempts from public.alert_deliveries where id = %s",
                                           (delivery,)).fetchone(), ("queued", 0))
        self.assertFalse(self.rpc("alert_begin_send", uuid4(), delivery, True))
        self.rpc("alert_global_pause", WORKER, "token_invalid")
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery, True))

    def test_a_late_digest_pushes_back_the_next_one(self):
        self.activate()
        self.channel(None, frequency="hourly")
        self.conn.execute("update public.alert_settings set next_due_at = now() - interval '1 minute'")
        self.job("first")
        delivery = self.batch(self.claim()["claims"][0], ["first"])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        # Discord asked for a retry, and the next slot passed before it went out.
        self.conn.execute("update public.alert_settings set next_due_at = now() - interval '1 minute'")
        self.rpc("alert_finish", WORKER, delivery, "sent", Jsonb({}))
        self.job("second")
        self.assertEqual(self.claim()["claims"], [])
        self.conn.execute("update public.alert_settings set next_due_at = now()")
        self.assertEqual(self.candidates(self.claim()), ["second"])

    def test_rows_written_without_a_decision_stay_suppressed(self):
        self.conn.execute("""insert into public.jobs (id, identity, company, title, location, url, source)
                             values ('old-code', 'old-code', 'Acme', 'Intern', 'Remote', 'https://example.test/1', 'greenhouse')""")
        self.assertEqual(self.conn.execute("select alert_suppressed from public.jobs").fetchone(), (True,))

    def test_bad_push_hosts_refused(self):
        for endpoint in (
            "http://fcm.googleapis.com/1", "https://fcm.googleapis.com.evil.test/1",
            "https://fcm.googleapis.com:443/1", "https://example.test@fcm.googleapis.com/1",
            "https://fcm.googleapis.com/1#fragment", "https://.push.apple.com/1",
            "https://x.notify.windows.com\\@example.test/1", "https://127.0.0.1/1",
        ):
            with self.subTest(endpoint=endpoint), self.assertRaises(psycopg.errors.InvalidParameterValue):
                self.device(endpoint=endpoint)
        for host in ("fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com",
                     "x.push.apple.com", "x.notify.windows.com"):
            self.assertIsInstance(self.device(endpoint=f"https://{host}/1"), UUID)

    def test_unlinking_discord_pauses_even_with_a_queued_delivery(self):
        self.activate()
        self.job("queued")
        delivery = self.batch(self.claim()["claims"][0], ["queued"])
        self.conn.execute("delete from auth.identities where user_id = %s", (A,))
        self.assertFalse(self.rpc("alert_begin_send", WORKER, delivery))
        state = self.settings()
        self.assertFalse(state["discordLinked"])
        channel = state["channels"][0]
        self.assertEqual((channel["status"], channel["pausedReason"]), ("paused", "unlinked"))

    def test_pause_end_skips_jobs_from_during_pause(self):
        self.activate()
        self.press("pause_week", "123456789")
        self.conn.execute("update public.alert_settings set paused_until = now() - interval '1 hour'")
        self.job("during", at=datetime.now(timezone.utc) - timedelta(hours=2))
        self.job("after")
        self.rpc("alert_tick_begin", WORKER)
        self.assertEqual(self.candidates(self.claim()), ["after"])

    def test_claim_applies_top_tracked_closed_and_both_dismissal_keys(self):
        self.activate()
        for job in ("keep", "saved", "hidden", "closed", "other-company", "role-hidden"):
            self.job(job, company="Other" if job == "other-company" else "Acme")
        role_hash = base64.urlsafe_b64encode(hashlib.sha256(b'["acme","role hidden"]').digest())[:16].decode()
        self.conn.execute("insert into public.user_jobs (user_id, job_id) values (%s, 'saved')", (A,))
        self.conn.execute("insert into public.recommendation_dismissals (user_id, identity) values (%s, 'hidden'), (%s, %s)",
                          (A, A, role_hash))
        self.conn.execute("update public.jobs set closed_at = now() where id = 'closed'")
        self.conn.execute("insert into public.user_top_company_overrides values (%s, 'Acme Inc.', 'add')", (A,))
        self.conn.execute("update public.user_preferences set only_top_companies = true")
        result = self.claim()
        self.assertEqual(self.candidates(result), ["keep"])
        self.assertTrue(result["claims"][0]["candidates"][0]["top"])

    def test_hidden_role_keys_match_the_site(self):
        # Keys from roleId in site/src/lib/feed-groups.ts.
        for title, key in (("C++ Developer Intern", "2sZleK8wyHEOHi5H"), ("C Developer Intern", "7yhPLBXZgeHJQYQS")):
            self.assertEqual(self.conn.execute("select public.alert_dismissal_key('Acme Inc.', %s)", (title,)).fetchone(), (key,))
        for title, words in (("Software Engineering Intern – Summer (2027)", "software engineer intern summer 2027"),
                             ("C#/.NET & Web_Dev: R+D ~ $50 <b>", "c net web dev r+d ~ $50 <b>"),
                             ("Jr. Data | AI Intern… “Remote”", "junior data | ai intern remote")):
            expected = base64.urlsafe_b64encode(hashlib.sha256(
                json.dumps(["acme", words], separators=(",", ":")).encode()).digest())[:16].decode()
            self.assertEqual(self.conn.execute("select public.alert_dismissal_key('Acme', %s)", (title,)).fetchone(), (expected,), title)

    def test_quiet_hours_skip_jobs_without_moving_cursor(self):
        self.activate()
        self.job("wait-for-morning")
        self.conn.execute("""
          update public.alert_settings set
            quiet_start = extract(hour from now() at time zone 'UTC')::int,
            quiet_end = (extract(hour from now() at time zone 'UTC')::int + 1) % 24
        """)
        before = self.conn.execute("select cursor_at from public.alert_settings").fetchone()
        self.assertEqual(self.claim()["claims"], [])
        self.assertEqual(self.conn.execute("select cursor_at from public.alert_settings").fetchone(), before)
        self.conn.execute("update public.alert_settings set quiet_end = quiet_start")
        self.assertEqual(self.candidates(self.claim()), ["wait-for-morning"])

    def test_test_messages_rate_limit_is_shared_by_channels(self):
        self.activate()
        self.device()
        self.channel(channel="phone")
        for channel in ("phone", "discord", "phone"):
            self.rpc("request_alert_test", A, channel, role="authenticated")
        with self.assertRaisesRegex(psycopg.errors.InvalidParameterValue, "alert_test_rate_limit"):
            self.rpc("request_alert_test", A, "discord", role="authenticated")
        kinds = [(claim["channel"], claim["kind"]) for claim in self.claim()["claims"]]
        self.assertCountEqual(kinds, [("discord", "test"), ("phone", "test")])

    def test_retry_uncertain_send_becomes_unknown(self):
        self.activate()
        self.job("in-flight")
        delivery = self.batch(self.claim()["claims"][0], ["in-flight"])
        self.assertTrue(self.rpc("alert_begin_send", WORKER, delivery))
        self.conn.execute("update public.alert_deliveries set send_started_at = now() - interval '91 seconds' where id = %s",
                          (delivery,))
        self.rpc("alert_tick_begin", uuid4())
        self.assertEqual(self.rpc("alert_retries", uuid4(), 10), [])
        self.assertEqual(self.conn.execute("select state, payload from public.alert_deliveries where id = %s",
                                           (delivery,)).fetchone(), ("unknown", None))

    def make_due(self):
        self.conn.execute("update public.alert_settings set next_due_at = now()")

    def tick(self):
        """Run the real sender once, with Discord and the push service faked."""
        if not (ROOT / "sender/node_modules/postgres").exists() and not os.environ.get("CI"):
            self.skipTest("run npm ci --prefix sender to test the sender against Postgres")
        done = subprocess.run(["node", str(ROOT / "tests/sender_tick.ts")], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout.splitlines()[-1])

    def test_the_real_sender_delivers_each_job_once(self):
        self.channel()
        self.device()
        self.channel(channel="phone")
        confirm = self.tick()
        self.assertEqual(confirm["summary"].get("sent"), 1, confirm)
        opened, posted = confirm["requests"]
        self.assertEqual(opened["body"], {"recipient_id": "1001"})
        self.assertEqual(opened["states"], ["queued"], "opening a DM must not mark the message as sending")
        self.assertTrue(posted["url"].endswith("/channels/555/messages"))
        self.assertEqual({c["status"] for c in self.settings()["channels"]}, {"active"})

        self.job("greenhouse:acme:1", title="Robotics Intern")
        self.job("greenhouse:acme:2", title="Robotics Technician")
        self.make_due()
        jobs = self.tick()
        # Someone whose new jobs don't all match is looked at once a run, not until the run gives up.
        self.assertEqual(jobs["summary"].get("claims"), 2, jobs)
        self.assertEqual(jobs["summary"].get("sent"), 2, jobs)
        opens, messages = [], []
        for request in jobs["requests"]:
            (opens if request["url"].endswith("/users/@me/channels") else messages).append(request["body"])
        self.assertEqual(opens, [{"recipient_id": "1001"}])
        self.assertEqual(len(messages), 2)
        for message in messages:
            self.assertIn("Robotics Intern", json.dumps(message))
        self.make_due()
        self.assertEqual(self.tick()["requests"], [])

    def test_a_claim_counts_people_with_nothing_new(self):
        self.activate()
        self.assertEqual(self.claim(), {"jobs": [], "claims": [], "due": 1})
        self.assertEqual(self.claim(), {"jobs": [], "claims": [], "due": 0})

    def test_a_job_that_changed_mid_run_waits_for_the_next_run(self):
        self.activate()
        self.job("greenhouse:acme:1")
        claim = self.claim()["claims"][0]
        self.conn.execute("update public.jobs set closed_at = now()")
        self.assertIsNone(self.batch(claim, ["greenhouse:acme:1"]))
        self.job("greenhouse:acme:2")
        self.assertEqual(self.claim()["claims"], [])
        self.make_due()
        self.assertEqual(len(self.claim()["claims"]), 1)

    def test_pausing_an_already_blocked_channel_does_not_claim_a_week(self):
        self.activate()
        self.conn.execute("update public.alert_settings set status = 'paused', paused_reason = 'dm_blocked'")
        self.assertNotEqual(self.press("pause_week", "123456789"), "paused")

    @unittest.skipUnless(os.environ.get("ALERT_PEAK_TEST") == "1", "set ALERT_PEAK_TEST=1 for the alert peak benchmark")
    def test_peak_wire_bytes_storage_and_claim_plan(self):
        import db

        sender = (ROOT / "sender/db.ts").read_text()
        packed_sql = "with claimed as materialized" + sender.split("with claimed as materialized", 1)[1].split(
            "from claimed`", 1
        )[0] + "from claimed"
        packed_sql = packed_sql.replace("${worker}", "%s").replace("${limit}", "%s")
        claim_sql = (ROOT / "supabase/migrations/20270101000900_alerts.sql").read_text().split(
            "-- BEGIN CLAIM QUERY", 1
        )[1].split("\n", 1)[1].split("\n  into claimed;", 1)[0]
        claim_sql = (claim_sql.replace("ctl.allowlist", "null::text[]").replace("ctl.max_sends", "100")
                     .replace("p_limit", "100").replace("tick_at", "statement_timestamp()")
                     .replace("p_worker", "'00000000-0000-0000-0000-00000000000a'::uuid"))
        cutoff = datetime.now(timezone.utc) - timedelta(days=1)
        now = datetime.now(timezone.utc) - timedelta(seconds=1)
        self.conn.execute("""
          insert into public.jobs (id, identity, company, title, location, url, source, first_seen, alert_suppressed)
          select 'jobright:old-' || n, 'old-' || n, 'Acme', 'Past Intern ' || n, 'Remote',
                 'https://example.test/old-' || n, 'jobright', %s - interval '1 day', false
          from generate_series(1, 20750) n
        """, (cutoff,))
        self.conn.execute("""
          insert into public.jobs (id, identity, company, title, location, url, source, first_seen, alert_suppressed)
          select 'fresh-' || n, 'fresh-' || n, 'Acme', 'Software Engineering Intern ' || n, 'Remote',
                 'https://example.test/fresh-' || n, 'greenhouse', %s, false
          from generate_series(1, 1500) n
        """, (now,))
        db.upsert_jobs([{"id": f"jobright:burst-{n}", "title": f"Burst Intern {n}"} for n in range(500)],
                       now, conn=self.conn)
        self.assertEqual(self.conn.execute(
            "select count(*), count(*) filter (where alert_suppressed) from public.jobs"
        ).fetchone(), (22750, 500))
        self.conn.execute("update public.alert_control set max_sends = 1000")
        # The claim looks up every job's copies in the published list.
        self.conn.execute("refresh materialized view public.feed_jobs_snapshot")
        self.conn.execute("analyze public.jobs; analyze public.feed_jobs_snapshot")

        @self.addCleanup
        def remove_benchmark_data():
            self.conn.execute("delete from auth.users; delete from public.alert_ledger_keys")

        for people, download_budget in ((50, 300_000_000), (500, 1_000_000_000)):
            with self.subTest(people=people):
                self.conn.execute("delete from auth.users; delete from public.alert_ledger_keys")
                self.conn.execute("""
                  insert into auth.users (id) select md5(n::text)::uuid from generate_series(1, %s) n;
                """, (people,))
                self.conn.execute("update public.profiles set discord_user_id = user_id::text")
                self.conn.execute("update public.user_preferences set roles = array['Intern']")
                self.conn.execute("""
                  insert into public.alert_settings (
                    user_id, channel, status, discord_user_id, consented_at, cursor_at, next_due_at, quiet_start, quiet_end
                  )
                  select user_id, channel, 'active',
                    case when channel = 'discord' then discord_user_id end, %s, %s, %s, 0, 0
                  from public.profiles cross join (values ('phone'), ('discord')) channels(channel)
                """, (cutoff, cutoff, now))
                self.conn.execute("""
                  insert into public.alert_devices (user_id, endpoint, endpoint_hash, p256dh, auth, label)
                  select user_id, endpoint, sha256(convert_to(endpoint, 'UTF8')), repeat('p', 87), repeat('a', 22), 'Phone'
                  from (select user_id, 'https://fcm.googleapis.com/fcm/send/' || user_id::text || repeat('X', 100)
                        as endpoint from public.profiles) devices
                """)
                self.conn.execute("analyze public.alert_settings; analyze public.alert_devices")
                with self.conn.transaction(force_rollback=True):
                    plan = self.conn.execute(("explain (analyze, buffers, settings) " + claim_sql).encode()).fetchall()
                print(f"Alert claim EXPLAIN ({people} people, 100 channels):\n" + "\n".join(row[0] for row in plan))

                downloaded = 0

                def wire(name, *args):
                    nonlocal downloaded
                    placeholders = ",".join(["%s"] * len(args))
                    result = self.conn.execute(f"select public.{name}({placeholders})::text".encode(), args).fetchone()
                    assert result is not None
                    value = result[0] or ""
                    downloaded += len(value.encode("utf-8"))
                    return json.loads(value) if value else None

                def wire_claim():
                    nonlocal downloaded
                    row = self.conn.execute(
                        ("select jobs::text, claims::text from (" + packed_sql + ") wire_columns").encode(), (WORKER, 100)
                    ).fetchone()
                    assert row is not None
                    # Ask psycopg to preserve the two actual JSON column values.
                    jobs, claims = row
                    downloaded += len(jobs.encode("utf-8")) + len(claims.encode("utf-8"))
                    return json.loads(jobs), json.loads(claims)

                tick_started = perf_counter()
                wire("alert_tick_begin", WORKER)
                wire("alert_retries", WORKER, 100)
                alerts = 0
                while True:
                    jobs, claims = wire_claim()
                    if not claims:
                        break
                    self.assertEqual(len(jobs), 1500)
                    for claim in claims:
                        target = "discord" if claim["channel"] == "discord" else claim["devices"][0]["id"]
                        packed = base64.b64decode(claim["packedCandidates"])
                        ids = [jobs[value >> 1]["identity"] for (value,) in struct.iter_unpack(">I", packed)]
                        self.assertEqual(len(ids), 1500)
                        prepared = wire("alert_create_batch", WORKER, UUID(claim["userId"]),
                                        claim["channel"], "jobs", ids, datetime.fromisoformat(claim["through"]),
                                        Jsonb([{"target": target, "payload": {"body": "sample digest"}}]))
                        assert prepared is not None
                        delivery = prepared[0]["deliveryId"]
                        self.assertTrue(wire("alert_begin_send", WORKER, delivery, False,
                                             claim["devices"][0]["endpoint"] if claim["channel"] == "phone" else None))
                        wire("alert_finish", WORKER, delivery, "sent", Jsonb({}))
                        alerts += 1
                wire("alert_tick_end", WORKER, Jsonb({"sent": alerts}))
                elapsed = perf_counter() - tick_started
                daily_bytes = downloaded
                self.assertEqual(alerts, 2 * people)
                self.assertLess(elapsed, 150, "the sender stops itself after 235 seconds")

                downloaded = 0
                idle_started = perf_counter()
                wire("alert_tick_begin", WORKER)
                wire("alert_retries", WORKER, 100)
                self.assertEqual(wire_claim(), ([], []))
                wire("alert_tick_end", WORKER, Jsonb({}))
                idle_elapsed = perf_counter() - idle_started
                month = 30 * daily_bytes + (4300 - 30) * downloaded
                print(f"Alerts at {people} people: {daily_bytes:,} bytes / {elapsed:.3f} s peak tick; "
                      f"{downloaded} bytes / {idle_elapsed:.3f} s idle tick; "
                      f"30 × {daily_bytes:,} + 4,270 × {downloaded} = {month:,} bytes/month.")
                self.assertLess(downloaded, 1000)

                # Materialize 35 days' registry and ledger occupancy at 1,500 jobs/day
                # and three keys per job. The preceding tick uses the actual RPCs.
                if people == 500:
                    self.conn.execute("""
                      insert into public.alert_ledger_keys (fingerprint, touched_on)
                      select public.alert_fingerprint('history:' || n), current_date - (n / 4500)
                      from generate_series(1, 34 * 4500) n
                    """)
                    self.conn.execute("""
                      insert into public.alert_ledger (user_id, channel, block, bits, touched_on)
                      select user_id, channel, block.id, ~B'0'::bit(2048), current_date
                      from public.alert_settings cross join (
                        select distinct key_number / 2048 as id from public.alert_ledger_keys
                      ) block on conflict do nothing
                    """)
                    storage = self.conn.execute("""
                      select sum(pg_total_relation_size(c.oid)) from pg_class c
                      where relnamespace = 'public'::regnamespace and relkind = 'r' and relname like 'alert_%'
                    """).fetchone()
                    assert storage is not None
                    source_index = self.conn.execute("select pg_relation_size('public.jobs_alert_source_idx')").fetchone()
                    assert source_index is not None
                    growth = storage[0] + source_index[0] + 1500 * 35 * 8
                    print(f"Alert storage at 500 people: {growth:,} bytes including source index and job timestamps.")
                    # Every job matches everyone here. The free database holds 500 MB.
                    self.assertLess(growth, 70_000_000)
                self.assertLess(month, download_budget, "packed wire format, all users match all eligible jobs")
