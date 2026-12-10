"""Exercise actual migration/retention SQL with SQLite FK enforcement and disk reopen.

This is not a Cloudflare D1 runtime or remote migration test.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
DAY = 86400000
SLOT = 300000


def migrate(db, *, through=None):
    db.execute("CREATE TABLE IF NOT EXISTS test_migrations (name TEXT PRIMARY KEY, digest TEXT NOT NULL)")
    for path in sorted((ROOT / "migrations").glob("*.sql")):
        if through is not None and path.name > through:
            break
        sql = path.read_text()
        digest = hashlib.sha256(sql.encode()).hexdigest()
        existing = db.execute("SELECT digest FROM test_migrations WHERE name = ?", (path.name,)).fetchone()
        if existing:
            if existing[0] != digest:
                raise ValueError("Previously applied migration changed")
            continue
        # D1 applies each migration as a unit. Include the local ledger write.
        try:
            db.executescript("BEGIN;\n" + sql)
            db.execute("INSERT INTO test_migrations VALUES (?, ?)", (path.name, digest))
            db.commit()
        except sqlite3.Error:
            db.rollback()
            raise


def retention_statements():
    return json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {retentionStatements} from './src/retention.mjs'; console.log(JSON.stringify(retentionStatements(400*86400000)))",
    ], cwd=ROOT, text=True))


def collect_deadline_fixtures():
    return json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e', """
          import { probeWorkload } from './prototype/worker.mjs';
          const probes = [];
          for (const [status, elapsedMs] of [[200, 9_999], [200, 10_000], [200, 10_001], [503, 100]]) {
            let now = 10;
            const { outcome, httpStatus, durationMs } = await probeWorkload({
              clock: () => now,
              fetchImpl: async () => {
                now += elapsedMs;
                return new Response(null, { status });
              },
            });
            probes.push([outcome, httpStatus, durationMs]);
          }
          console.log(JSON.stringify(probes));
        """,
    ], cwd=ROOT, text=True))


def summarize_deadline_slots(db):
    cursor = db.cursor()
    cursor.row_factory = sqlite3.Row
    observations = [dict(row) for row in cursor.execute("""
      SELECT scheduled_at_ms AS scheduledAtMs, observed_at_ms AS completedAtMs,
        CASE WHEN outcome = 'success' THEN 'success' ELSE 'failure' END AS outcome,
        duration_ms AS latencyMs, 'primary' AS kind
      FROM observations
      UNION ALL
      SELECT scheduled_at_ms, observed_at_ms,
        CASE WHEN outcome = 'success' THEN 'success' ELSE 'failure' END,
        duration_ms, 'confirmation'
      FROM confirmation_observations
      ORDER BY scheduledAtMs
    """)]
    return json.loads(subprocess.check_output([
        'node', '--input-type=module', '-e', """
          import { readFileSync } from 'node:fs';
          import { calculateAvailability, calculateStatus } from './src/metrics.mjs';
          const observations = JSON.parse(readFileSync(0, 'utf8'));
          const primaries = observations.filter(({ kind }) => kind === 'primary');
          const enabledPeriods = [{ startMs: 0, endMs: null }];
          const summaries = [observations, primaries].map((sample) => primaries.map(({ scheduledAtMs: startMs }) => {
            const nowMs = startMs + 25_000;
            const inputs = { observations: sample.filter((row) => row.scheduledAtMs <= startMs), enabledPeriods, nowMs };
            return {
              availability: calculateAvailability({ ...inputs, window: { startMs, endMs: nowMs } }),
              status: calculateStatus(inputs),
            };
          }));
          console.log(JSON.stringify(summaries));
        """,
    ], cwd=ROOT, text=True, input=json.dumps(observations)))


class MigrationsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "operations.sqlite"
        self.db = self.create_database()

    def create_database(self, *, through=None):
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA foreign_keys = ON")
        migrate(db, through=through)
        db.execute("INSERT INTO services VALUES ('portfolio', 'Portfolio', 0)")
        db.execute("INSERT INTO service_configs (service_id, version, target_key, created_at_ms) VALUES ('portfolio', 1, 'portfolio', 0)")
        db.execute("INSERT INTO monitoring_periods VALUES ('initial', 'portfolio', 1, 0, NULL)")
        return db

    def tearDown(self):
        self.db.close()
        self.temp.cleanup()

    def observation(self, slot=0, outcome="success", status=200, run_id="run-1", *, duration_ms=100, observed_after_ms=100):
        observed_at_ms = slot + observed_after_ms
        self.db.execute("INSERT INTO collector_runs VALUES (?, 'portfolio', 1, ?, ?, ?, 'completed', NULL)", (run_id, slot, slot, observed_at_ms))
        self.db.execute("INSERT INTO observations VALUES ('portfolio', ?, 1, ?, ?, ?, ?, ?)",
                        (slot, run_id, observed_at_ms, outcome, status, duration_ms))

    def rejects(self, sql, bindings=()):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(sql, bindings)

    def test_fresh_schema_replay_and_disk_persistence(self):
        self.observation()
        self.db.commit()
        self.db.close()
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA foreign_keys = ON")
        migrate(self.db)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observations").fetchone()[0], 1)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_no_observations_are_seeded_by_migration(self):
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observations").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM public_summaries").fetchone()[0], 0)

    def test_deadline_guard_for_both_tables(self):
        with self.assertRaisesRegex(sqlite3.IntegrityError, "probe deadline"):
            self.observation(duration_ms=10001)
        self.observation(outcome='http_error', status=503, run_id='failed-primary')
        with self.assertRaisesRegex(sqlite3.IntegrityError, "probe deadline"):
            self.db.execute("INSERT INTO confirmation_observations VALUES ('portfolio', 0, 10101, 'success', 200, 10001)")

    def test_stored_deadline_results_feed_both_metrics(self):
        before_deadline, at_deadline, after_deadline, http_error = collect_deadline_fixtures()
        cases = [
            (before_deadline, None),
            (at_deadline, None),
            (after_deadline, before_deadline),
            (http_error, at_deadline),
            (http_error, after_deadline),
        ]
        for index, ((outcome, status, duration), confirmation) in enumerate(cases):
            slot = index * SLOT
            self.observation(slot, outcome, status, f'run-{index}', duration_ms=duration, observed_after_ms=duration)
            if confirmation:
                retry_duration = confirmation[2]
                self.db.execute("INSERT INTO confirmation_observations VALUES ('portfolio', ?, ?, ?, ?, ?)",
                                (slot, slot + duration + retry_duration, *confirmation))
        self.db.commit()
        self.db.close()
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA foreign_keys = ON")
        with_confirmations, primary_only = summarize_deadline_slots(self.db)
        self.assertEqual(with_confirmations, primary_only)
        self.assertEqual([(slot['status']['state'], slot['status']['reason']) for slot in with_confirmations], [
            ('degraded', 'slow_response'), ('degraded', 'slow_response'), ('degraded', 'first_failure'),
            ('down', 'consecutive_failures'), ('down', 'consecutive_failures'),
        ])
        for index, summary in enumerate(with_confirmations):
            availability = summary['availability']
            success = int(index < 2)
            self.assertEqual(availability['successfulPrimary'], success)
            self.assertEqual(availability['completedPrimary'], 1)
            self.assertEqual(availability['expectedPrimary'], 1)
            self.assertEqual(availability['availabilityPercent'], 100 * success)
            self.assertEqual(summary['status']['lastLatencyMs'], cases[index][0][2])

    def test_deadline_upgrade_from_0001_repairs_history_atomically(self):
        self.db.close()
        self.path = self.path.with_name('operations-v1.sqlite')
        self.db = self.create_database(through='0001_operations.sql')
        self.observation(status=204, duration_ms=10000.25, observed_after_ms=10001)
        self.observation(SLOT, 'http_error', 503, 'run-2', duration_ms=10001, observed_after_ms=10001)
        self.observation(2 * SLOT, 'timeout', None, 'run-3', duration_ms=10000, observed_after_ms=10000)
        self.observation(3 * SLOT, 'success', 200, 'run-4', duration_ms=10000, observed_after_ms=10000)
        self.db.executemany("INSERT INTO confirmation_observations VALUES ('portfolio', ?, ?, 'success', ?, ?)", [
            (SLOT, SLOT + 20002, 200, 10001),
            (2 * SLOT, 2 * SLOT + 20000, 204, 10000),
        ])
        self.db.commit()

        primary_sql = "SELECT * FROM observations ORDER BY scheduled_at_ms"
        confirmation_sql = "SELECT * FROM confirmation_observations ORDER BY scheduled_at_ms"
        original_primary = self.db.execute(primary_sql).fetchall()
        original_confirmations = self.db.execute(confirmation_sql).fetchall()
        self.db.executescript("""
          CREATE TRIGGER fail_migration_ledger BEFORE INSERT ON test_migrations BEGIN
            SELECT RAISE(ABORT, 'simulated ledger failure');
          END;
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "simulated ledger failure"):
            migrate(self.db)
        self.assertEqual(self.db.execute(primary_sql).fetchall(), original_primary)
        self.assertEqual(self.db.execute(confirmation_sql).fetchall(), original_confirmations)
        self.assertEqual(self.db.execute("SELECT name FROM test_migrations").fetchall(), [('0001_operations.sql',)])
        self.db.execute("DROP TRIGGER fail_migration_ledger")

        migrate(self.db)
        self.db.close()
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA foreign_keys = ON")
        migrate(self.db)
        self.assertEqual(self.db.execute(primary_sql).fetchall(), [
            ('portfolio', 0, 1, 'run-1', 10001, 'timeout', None, 10000.25), *original_primary[1:],
        ])
        self.assertEqual(self.db.execute(confirmation_sql).fetchall(), [
            ('portfolio', SLOT, SLOT + 20002, 'timeout', None, 10001), original_confirmations[1],
        ])
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(self.db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.rejects("UPDATE observations SET duration_ms = 10000 WHERE scheduled_at_ms = 0")
        self.rejects("UPDATE confirmation_observations SET duration_ms = 10000")
        self.rejects("DELETE FROM observations WHERE scheduled_at_ms = ?", (SLOT,))
        self.rejects("DELETE FROM collector_runs WHERE id = 'run-1'")

    def test_state_checkpoint_is_private_durable_and_period_scoped(self):
        self.db.execute("INSERT INTO service_state_checkpoints VALUES ('portfolio', 0, 300000, 1, 2, 0, 300100)")
        self.rejects("UPDATE service_state_checkpoints SET active_period_start_ms = 1")
        self.rejects("UPDATE service_state_checkpoints SET established_down = 0")
        self.rejects("UPDATE service_state_checkpoints SET recovery_streak = 1")
        self.rejects("UPDATE service_state_checkpoints SET failure_streak = 3")
        self.db.commit()
        self.db.close()
        self.db = sqlite3.connect(self.path)
        self.db.execute("PRAGMA foreign_keys = ON")
        self.assertEqual(self.db.execute("SELECT established_down, failure_streak FROM service_state_checkpoints").fetchone(), (1, 2))

    def test_primary_slot_unique_and_confirmation_does_not_replace_failure(self):
        self.observation(outcome="http_error", status=503)
        self.rejects("INSERT INTO observations SELECT * FROM observations")
        self.db.execute("INSERT INTO confirmation_observations VALUES ('portfolio', 0, 200, 'success', 200, 80)")
        self.rejects("INSERT INTO confirmation_observations SELECT * FROM confirmation_observations")
        self.rejects("UPDATE observations SET outcome = 'success', http_status = 200")
        self.assertEqual(self.db.execute("SELECT outcome FROM observations").fetchone()[0], "http_error")

    def test_foreign_keys_configurations_and_enabled_intervals(self):
        self.rejects("INSERT INTO services VALUES ('arbitrary-target', 'Bad', 0)")
        self.rejects("UPDATE service_configs SET slow_ms = 1000")
        self.rejects("INSERT INTO monitoring_periods VALUES ('overlap', 'portfolio', 1, 1, 300000)")
        self.db.execute("UPDATE monitoring_periods SET ends_at_ms = 300000")
        self.db.execute("INSERT INTO collector_runs VALUES ('disabled', 'portfolio', 1, 300000, 300000, 300100, 'completed', NULL)")
        self.rejects("INSERT INTO observations VALUES ('portfolio', 300000, 1, 'disabled', 300100, 'success', 200, 100)")
        self.rejects("INSERT INTO collector_runs VALUES ('bad-slot', 'portfolio', 1, 1, 1, 2, 'completed', NULL)")
        self.rejects("INSERT INTO observations VALUES ('portfolio', 0, 1, 'missing', 100, 'success', 200, 100)")

    def test_outcome_and_collector_error_constraints(self):
        self.db.execute("INSERT INTO collector_runs VALUES ('failed', 'portfolio', 1, 0, 0, 100, 'failed', 'storage')")
        self.rejects("INSERT INTO observations VALUES ('portfolio', 0, 1, 'failed', 100, 'success', NULL, 100)")
        self.rejects("INSERT INTO observations VALUES ('portfolio', 0, 1, 'failed', 100, 'success', 503, 100)")
        self.rejects("INSERT INTO observations VALUES ('portfolio', 0, 1, 'failed', 100, 'collector_error', NULL, 100)")
        self.rejects("INSERT INTO collector_runs VALUES ('incomplete', 'portfolio', 1, 0, 0, NULL, 'completed', NULL)")

    def test_ready_unpublished_and_rollback_history(self):
        for deploy_id, state, time in [('old', 'ready', 1), ('attempt', 'pending', 2), ('new', 'ready', 3)]:
            self.db.execute("INSERT INTO deployments VALUES (?, 'portfolio', 'netlify', ?, ?, ?, ?, NULL, NULL)", (deploy_id, 'a' * 40, state, time, time))
        self.rejects("INSERT INTO deployment_publications VALUES ('invalid', 'portfolio', 'attempt', 4)")
        for publication, deploy_id, time in [('p1', 'old', 5), ('p2', 'new', 6), ('rollback', 'old', 7)]:
            self.db.execute("INSERT INTO deployment_publications VALUES (?, 'portfolio', ?, ?)", (publication, deploy_id, time))
        self.assertEqual(self.db.execute("SELECT deployment_id FROM deployment_publications ORDER BY verified_at_ms DESC LIMIT 1").fetchone()[0], 'old')
        self.rejects("UPDATE deployments SET commit_sha = ? WHERE id = 'old'", ('b' * 40,))
        self.rejects("UPDATE deployment_publications SET deployment_id = 'new' WHERE id = 'rollback'")

    def test_retention_deletes_children_in_bounds_and_preserves_current_publication(self):
        self.observation(outcome="http_error", status=500)
        self.db.execute("INSERT INTO confirmation_observations VALUES ('portfolio', 0, 200, 'success', 200, 90)")
        self.db.execute("INSERT INTO deployments VALUES ('live', 'portfolio', 'netlify', ?, 'ready', 0, 0, NULL, NULL)", ('a' * 40,))
        self.db.execute("INSERT INTO deployment_publications VALUES ('current', 'portfolio', 'live', 0)")
        for i in range(125):
            self.db.execute("INSERT INTO owner_audit_events VALUES (?, 'owner', 'incident_update', 'incident', 0, 'request')", (str(i),))
        self.db.execute("INSERT INTO incidents VALUES ('open', 'portfolio', 'Unresolved', 'investigating', 0, NULL, 1)")
        self.db.execute("INSERT INTO incidents VALUES ('closed', 'portfolio', 'Resolved', 'resolved', 0, 1, 1)")
        self.db.execute("INSERT INTO incident_updates VALUES ('update', 'closed', 'Done', 1)")
        for statement in retention_statements():
            cursor = self.db.execute(statement['sql'], statement['bindings'])
            self.assertLessEqual(cursor.rowcount, 100)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observations").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM collector_runs").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM owner_audit_events").fetchone()[0], 25)
        self.assertEqual(self.db.execute("SELECT id FROM incidents").fetchall(), [('open',)])
        self.assertEqual(self.db.execute("SELECT id FROM deployments").fetchall(), [('live',)])
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_cleanup_resumes_child_backlog_without_losing_checkpoint_or_current_pointer(self):
        for i in range(125):
            self.observation(slot=i * 300000, outcome='timeout', status=None, run_id=f'run-{i}')
            self.db.execute("INSERT INTO confirmation_observations VALUES ('portfolio', ?, ?, 'success', 200, 80)", (i * 300000, i * 300000 + 200))
        self.db.execute("INSERT INTO service_state_checkpoints VALUES ('portfolio', 0, 37200000, 1, 2, 0, 37200100)")
        for i in range(3):
            self.db.execute("INSERT INTO deployments VALUES (?, 'portfolio', 'netlify', ?, 'ready', 0, 0, NULL, NULL)", (f'd-{i}', 'a' * 40))
            self.db.execute("INSERT INTO deployment_publications VALUES (?, 'portfolio', ?, ?)", (f'p-{i}', f'd-{i}', i))
        self.db.execute("INSERT INTO provider_sync_state VALUES ('portfolio', 'p-0', 3, 3, NULL)")
        for statement in retention_statements():
            self.db.execute(statement['sql'], statement['bindings'])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observations").fetchone()[0], 25)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM confirmation_observations").fetchone()[0], 25)
        for statement in retention_statements():
            self.db.execute(statement['sql'], statement['bindings'])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observations").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM collector_runs").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM service_state_checkpoints").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT current_publication_id FROM provider_sync_state").fetchone()[0], 'p-0')
        self.assertEqual(self.db.execute("SELECT id FROM deployments ORDER BY id").fetchall(), [('d-0',), ('d-2',)])
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_scratch_database_is_separate(self):
        with sqlite3.connect(':memory:') as scratch:
            scratch.executescript((ROOT / 'prototype/0001_scratch.sql').read_text())
            self.assertEqual(scratch.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(), [('prototype_samples',)])


if __name__ == '__main__':
    unittest.main()
