import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import URLError

from tools.self_evolution.memory_accounting import aggregate, bound_records, digest, ingest, make_binding, normalize, status_snapshot, sync_current
from tools.self_evolution.store import Store


class MemoryAccountingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = Store(self.root / "run")
        self.addCleanup(self.store.close)
        self.journal = self.root / "journal.jsonl"

    def row(self, req="one", **overrides):
        return {"component": "long_term_memory", "provider": "bailian-token-plan", "requested_model": "qwen3.8-flash",
                "response_model": "qwen3.8-flash", "request_id": req, "operation": "retain", "timestamp": 1790354000,
                "http_status": 200, "usage": {"prompt_tokens": 100, "completion_tokens": 5, "prompt_tokens_details": {"cached_tokens": 80}}, **overrides}

    def binding(self, rows, ownership=None):
        self.journal.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return make_binding(journal=self.journal, journal_id="fixture-2026", owner_run_root=self.store.root,
                            start_offset=0, end_offset=self.journal.stat().st_size,
                            ownership=ownership or {"kind": "exclusive_service", "service_id": "fixture", "reason": "isolated test"})

    def attempt(self):
        task = self.store.enqueue("analysis", {"kind": "command", "argv": ["true"], "gpus": 0})
        claim = self.store.claim("test", {"max_workers": 1, "max_gpus": 0})
        self.store.finish(task, claim["attempt_id"], {"outcome": "completed"}, owner="test")
        return {"task_id": task, "attempt_id": claim["attempt_id"]}

    def test_cross_attempt_dedup_and_cache_is_subset(self):
        binding = self.binding([self.row(), self.row(), self.row(None, usage=None, http_status=503)])
        receipt = ingest(self.store, binding, **self.attempt())
        self.assertEqual(receipt["imported_requests"], 2)
        self.assertEqual(receipt["deduplicated_requests"], 1)
        again = ingest(self.store, binding, **self.attempt())
        self.assertEqual(again["imported_requests"], 0)
        rows = [dict(row) for row in self.store.db.execute("SELECT * FROM usage")]
        known = next(r for r in rows if r["input_tokens"] is not None)
        self.assertEqual((known["input_tokens"], known["cached_input_tokens"]), (100, 80))
        unknown = next(r for r in rows if r["input_tokens"] is None)
        self.assertIsNone(unknown["output_tokens"])
        self.assertTrue(all(r["cost_cny"] is None for r in rows))

    def test_shared_service_requires_request_allowlist(self):
        binding = self.binding([self.row("mine"), self.row("other")],
             {"kind": "request_ids", "request_ids": ["mine"], "reason": "native task receipt"})
        result = ingest(self.store, binding, **self.attempt())
        self.assertEqual(result["bound_requests"], 1)
        self.assertEqual(result["imported_requests"], 1)
        with self.assertRaises(ValueError):
            self.binding([self.row()], {"kind": "shared", "reason": "ambiguous"})

    def test_other_run_and_mutated_prefix_rejected(self):
        binding = self.binding([self.row()])
        other = dict(binding, owner_run_root=str(self.root / "different"))
        with self.assertRaises(ValueError):
            ingest(self.store, other, **self.attempt())
        self.journal.write_text(self.journal.read_text().replace('"one"', '"two"'))
        with self.assertRaises(ValueError):
            bound_records(binding)

    def test_append_safe_range_does_not_sweep_future_requests(self):
        binding = self.binding([self.row("owned")])
        with self.journal.open("a") as out:
            out.write(json.dumps(self.row("later-other-run")) + "\n")
        self.assertEqual(len(bound_records(binding)), 1)

    def test_unknown_usage_and_native_embedding_normalize_honestly(self):
        unknown = normalize(self.row(usage={"total_tokens": 20}))
        self.assertIsNone(unknown["input_tokens"])
        self.assertIsNone(unknown["output_tokens"])
        embedding = normalize(self.row(usage={"input_tokens": 30, "output_tokens": 1, "total_tokens": 31}))
        self.assertEqual(embedding["input_tokens"], 30)
        self.assertIsNone(embedding["cached_input_tokens"])
        group = aggregate([self.row(), self.row(usage=None)])[0]
        self.assertIsNone(group["input_tokens"])
        self.assertEqual(group["known_input_tokens"], 100)
        self.assertEqual(group["unknown_requests"], 1)

    def test_snapshot_readonly_and_unbound_not_attributed(self):
        state = self.root / "state"
        def offline(*args, **kwargs):
            raise URLError("fixture")
        snapshot = status_snapshot({"state_dir": str(state), "banks": {"engineering": "eng"}}, opener=offline)
        self.assertFalse(snapshot["service"]["available"])
        self.assertEqual(snapshot["usage"]["scope"], "unbound_not_attributed")
        self.assertIsNone(snapshot["usage"]["requests"])
        self.assertFalse(state.exists())

    def sync_config(self):
        attempt = self.attempt()
        owner_file = self.root / "exclusive-owner.json"
        owner_file.write_text(json.dumps({"mode": "exclusive_service", "owner_run_root": str(self.store.root),
            "journal_id": "fixture-2026", "generation": "first", "service_id": "fixture"}))
        return {"owner_run_root": str(self.store.root), "journal": str(self.journal), "journal_id": "fixture-2026",
            "ownership_generation": "first", "service_id": "fixture", "reason": "explicit isolated test",
            "active_ownership_file": str(owner_file), "start_offset": self.journal.stat().st_size,
            "start_prefix_sha256": digest(self.journal.read_bytes()),
            "accounting_task": attempt["task_id"], "accounting_attempt": attempt["attempt_id"]}

    def test_sync_highwater_excludes_prior_history_and_only_new_events(self):
        self.binding([self.row("prior-run")])
        config = self.sync_config()
        unchanged = sync_current(self.store.root, config)
        self.assertEqual(unchanged["status"], "unchanged")
        with self.journal.open("a") as out:
            out.write(json.dumps(self.row("new-run")) + "\n")
        updated = sync_current(self.store.root, config)
        self.assertEqual(updated["imported_requests"], 1)
        count = self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='memory_usage_imported'").fetchone()[0]
        self.assertEqual(sync_current(self.store.root, config)["status"], "unchanged")
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='memory_usage_imported'").fetchone()[0], count)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM usage").fetchone()[0], 1)

    def test_sync_publishes_empty_then_cumulative_binding_without_prior_history(self):
        self.binding([self.row("prior-run")])
        config = self.sync_config()
        first = sync_current(self.store.root, config)
        path = Path(first["current_binding"])
        empty = json.loads(path.read_text())
        self.assertEqual(empty["start_offset"], config["start_offset"])
        self.assertEqual(empty["end_offset"], config["start_offset"])
        self.assertEqual(bound_records(empty), [])
        initial_mtime = path.stat().st_mtime_ns
        sync_current(self.store.root, config)
        self.assertEqual(path.stat().st_mtime_ns, initial_mtime)
        for request in ["one", "two", "one"]:
            with self.journal.open("a") as out:
                out.write(json.dumps(self.row(request)) + "\n")
            sync_current(self.store.root, config)
        cumulative = json.loads(path.read_text())
        self.assertEqual([r[2]["request_id"] for r in bound_records(cumulative)], ["one", "two", "one"])
        def offline(*args, **kwargs):
            raise URLError("fixture")
        snapshot = status_snapshot({"state_dir": str(self.root / "state")}, binding=cumulative, opener=offline)
        self.assertEqual(snapshot["usage"]["scope"], "explicit_bound_range")
        self.assertEqual(snapshot["usage"]["requests"], 2)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM usage").fetchone()[0], 2)
        path.unlink()
        restored = sync_current(self.store.root, config)
        self.assertEqual(restored["status"], "unchanged")
        self.assertEqual(json.loads(path.read_text()), cumulative)

    def test_sync_defers_partial_line_then_imports_once(self):
        self.binding([])
        config = self.sync_config()
        raw = json.dumps(self.row("partial"))
        self.journal.write_text(raw[:50])
        result = sync_current(self.store.root, config)
        self.assertEqual(result["incomplete_tail_bytes"], 50)
        self.assertEqual(result["status"], "unchanged")
        self.journal.write_text(raw + "\n")
        self.assertEqual(sync_current(self.store.root, config)["imported_requests"], 1)

    def test_sync_owner_handoff_revokes_old_loop_and_rejects_other_run(self):
        self.binding([])
        config = self.sync_config()
        owner = Path(config["active_ownership_file"])
        receipt = json.loads(owner.read_text())
        receipt["generation"] = "next-run"
        owner.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, "no longer exclusively"):
            sync_current(self.store.root, config)
        with self.assertRaisesRegex(ValueError, "different run"):
            sync_current(self.root / "wrong", config)

    def test_sync_replay_after_lost_checkpoint_deduplicates(self):
        self.binding([])
        config = self.sync_config()
        self.journal.write_text(json.dumps(self.row("one")) + "\n")
        result = sync_current(self.store.root, config)
        Path(result["checkpoint"]).unlink()  # crash after transaction, before checkpoint
        replay = sync_current(self.store.root, config)
        self.assertEqual(replay["imported_requests"], 0)
        self.assertEqual(replay["deduplicated_requests"], 1)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM usage").fetchone()[0], 1)

    def test_sync_replaced_or_mutated_journal_fails_closed(self):
        self.binding([])
        config = self.sync_config()
        self.journal.write_text(json.dumps(self.row("one")) + "\n")
        sync_current(self.store.root, config)
        replacement = self.journal.with_suffix(".replacement")
        replacement.write_bytes(self.journal.read_bytes())
        replacement.replace(self.journal)
        with self.assertRaisesRegex(ValueError, "rotated/replaced"):
            sync_current(self.store.root, config)


if __name__ == "__main__":
    unittest.main()
