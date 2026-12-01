from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import URLError

from tools.self_evolution.memory import Memory
from tools.self_evolution.memory_gateway import Gateway, embedding_request, embedding_response


class Response(BytesIO):
    status = 200
    headers = {"x-request-id": "receipt-1"}

    def __init__(self, data):
        super().__init__(json.dumps(data).encode())


class MemoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.requests = []
        self.response = {"operation_id": "upstream"}
        self.memory = Memory({"state_dir": self.tmp.name, "source": {"artifact": "fixture", "revision": "v1"},
                              "fallback_paths": ["/facts"]}, opener=self.open)

    def open(self, request, **kwargs):
        self.requests.append(request)
        return Response(self.response)

    def test_async_idempotent_retain_and_changed_id_rejection(self):
        one = self.memory.call("retain", event_id="incident/1", content="A schema change fixed registration.")
        two = self.memory.call("retain", event_id="incident/1", content="A schema change fixed registration.")
        self.assertEqual(one["operation_id"], two["operation_id"])
        self.assertTrue(two["deduplicated"])
        self.assertEqual(len(self.requests), 1)
        body = json.loads(self.requests[0].data)
        self.assertTrue(body["async"])
        self.assertEqual(body["operation_id"], one["operation_id"])
        conflict = self.memory.call("retain", event_id="incident/1", content="Different claim")
        self.assertFalse(conflict["available"])
        self.assertEqual(len(self.requests), 1)

    def test_timeout_retries_same_upstream_operation_and_keeps_source(self):
        calls = []
        def unavailable(request, **kwargs):
            calls.append(json.loads(request.data))
            raise URLError("unavailable")
        self.memory.opener = unavailable
        first = self.memory.call("retain", event_id="timeout", content="Known evidence")
        self.assertFalse(first["available"])
        self.assertTrue(self.memory.doc_path("engineering", "timeout").exists())
        self.memory.opener = self.open
        second = self.memory.call("retain", event_id="timeout", content="Known evidence")
        self.assertEqual(calls[0]["operation_id"], second["operation_id"])

    def test_correction_preserves_source_and_filters_stale_derived_results(self):
        original = self.memory.call("retain", event_id="old", content="Fixture driver was guessed to be the root cause.")
        self.memory.call("correct", event_id="new", content="Verified root cause was missing RGB receipt, not driver.", supersedes=["old"])
        self.response = {"results": [{"text": "old", "type": "world", "document_id": original["document_id"]},
                                     {"text": "new", "type": "world", "document_id": "new-doc"}],
                         "entities": {"driver": {"observations": ["Wrong old cause"]}},
                         "chunks": {"old": {"text": "wrong"}}, "source_facts": {"stale": {"text": "wrong"}}}
        result = self.memory.call("recall", query="root cause")
        self.assertEqual([r["text"] for r in result["data"]["results"]], ["new"])
        self.assertEqual(json.loads(self.requests[-1].data)["types"], ["world", "experience"])
        self.assertTrue(self.memory.doc_path("engineering", "old").exists())
        reflected = self.memory.call("reflect", query="root cause")
        self.assertFalse(reflected["available"])
        self.assertTrue(reflected["fallback"]["available"])
        self.assertTrue(self.requests[-1].full_url.endswith("/memories/recall"))
        self.assertEqual(set(result["data"]), {"results"})
        self.assertNotIn("Wrong old cause", json.dumps(reflected))

    def test_invalid_correction_does_not_invalidate_bank(self):
        self.memory.call("retain", event_id="old", content="Original correct evidence")
        self.memory.call("retain", event_id="existing", content="Another immutable event")
        for params in [dict(event_id="empty", content=""), dict(event_id="existing", content="Conflicting body"),
                       dict(event_id="bad-source", content="Correction", source="not-an-object")]:
            result = self.memory.call("correct", supersedes=["old"], **params)
            self.assertEqual(result["error"], "invalid_memory_request")
            self.assertEqual(self.memory._corrections("engineering"), [])
        self.memory.opener = lambda *a, **k: (_ for _ in ()).throw(URLError("offline"))
        valid = self.memory.call("correct", event_id="valid-network-failure", content="Evidence changed", supersedes=["old"])
        self.assertEqual(valid["error"], "memory_unavailable")
        self.assertEqual(len(self.memory._corrections("engineering")), 1)

    def test_journal_failure_does_not_hide_success_or_fallback(self):
        self.memory._journal = lambda *a: (_ for _ in ()).throw(OSError("No space"))
        self.response = {"results": []}
        success = self.memory.call("recall", query="evidence")
        self.assertTrue(success["available"])
        self.assertEqual(success["audit_warning"]["metering_status"], "unknown")
        self.memory.opener = lambda *a, **k: (_ for _ in ()).throw(URLError("offline"))
        failure = self.memory.call("recall", query="evidence")
        self.assertFalse(failure["available"])
        self.assertIn("fallback", failure)

    def test_unavailable_is_not_fake_memory_and_unknown_bank_does_not_call(self):
        self.memory.opener = lambda *a, **k: (_ for _ in ()).throw(URLError("offline"))
        result = self.memory.call("recall", query="source")
        self.assertFalse(result["available"])
        self.assertEqual(result["fallback"]["paths"], ["/facts"])
        self.assertNotIn("results", result)
        self.assertFalse(self.memory.call("recall", "evaluation-private", query="hidden")["available"])

    def test_research_source_metadata_and_operation_receipt(self):
        result = self.memory.call("retain", "research-dev", event_id="paper/v1", content="Paper proposes method X; not yet validated.",
                                  source={"url": "https://example.org/paper", "commit": "abc"}, knowledge_status="hypothesis")
        item = json.loads(self.requests[-1].data)["items"][0]
        self.assertIn("research-dev", self.requests[-1].full_url)
        self.assertIn("hypothesis", item["context"])
        self.assertEqual(json.loads(item["metadata"]["source"])["commit"], "abc")
        self.response = {"status": "completed"}
        status = self.memory.call("operation_status", "research-dev", operation_id=result["operation_id"])
        self.assertEqual(status["data"]["status"], "completed")


class GatewayTests(unittest.TestCase):
    def test_paid_success_survives_usage_journal_disk_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            def opener(request, **kwargs):
                calls.append(request)
                return Response({"model": "qwen3.8-flash", "usage": {"prompt_tokens": 42}, "choices": []})
            gateway = Gateway(Path(tmp)/"usage.jsonl", chat_key="key", embedding_key="key", opener=opener)
            gateway.record = lambda *a: (_ for _ in ()).throw(PermissionError("unwritable"))
            status, result = gateway.call("/retain/v1/chat/completions", {"model": "qwen3.8-flash", "messages": []})
            self.assertEqual(status, 200)
            self.assertEqual(result["usage"]["prompt_tokens"], 42)
            self.assertEqual(result["clawspine_metering_warning"]["metering_status"], "unknown")
            self.assertEqual(len(calls), 1)

    def test_native_batch_conversion_and_reordering(self):
        payload, texts = embedding_request({"input": ["English", "中文"]}, 3)
        self.assertEqual(payload["input"]["contents"], [{"text": "English"}, {"text": "中文"}])
        native = {"output": {"embeddings": [{"index": 1, "embedding": [4, 5, 6]}, {"index": 0, "embedding": [1, 2, 3]}]}, "usage": {"input_tokens": 9}}
        result = embedding_response(native, 2, 3)
        self.assertEqual(result["data"][0]["embedding"], [1, 2, 3])
        self.assertEqual(result["usage"], native["usage"])

    def test_vectors_fail_closed_on_missing_index_wrong_dimension_or_nan(self):
        for entries in [[], [{"index": 0, "embedding": [1]}], [{"index": 0, "embedding": [float("nan"), 1]}],
                        [{"index": 0, "embedding": [1, 2]}, {"index": 0, "embedding": [1, 2]}]]:
            with self.assertRaises(ValueError):
                embedding_response({"output": {"embeddings": entries}}, 1, 2)

    def test_generation_usage_logged_without_prompt_or_secret(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []
            def opener(request, **kwargs):
                calls.append(request)
                return Response({"model": "qwen3.8-flash", "usage": {"prompt_tokens": 42}, "choices": []})
            gateway = Gateway(Path(tmp)/"usage.jsonl", chat_key="secret-key", embedding_key="other-key", opener=opener)
            code, data = gateway.call("/retain/v1/chat/completions", {"model": "qwen3.8-flash", "messages": [{"role": "user", "content": "private-prompt"}]})
            self.assertEqual(code, 200)
            self.assertFalse(json.loads(calls[0].data)["enable_thinking"])
            raw = gateway.journal.read_text()
            self.assertNotIn("private-prompt", raw)
            self.assertNotIn("secret-key", raw)
            self.assertEqual(json.loads(raw)["operation"], "retain")
            self.assertEqual(json.loads(raw)["usage"]["prompt_tokens"], 42)


if __name__ == "__main__":
    unittest.main()
