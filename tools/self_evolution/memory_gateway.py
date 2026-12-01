"""Small, loopback-only provider adapter for Hindsight (no local models).

Chat requests keep the OpenAI protocol; embedding requests use Tongyi's native
multimodal endpoint. The journal contains usage and identities, never prompts,
vectors, credentials, or full provider error bodies.
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import os
from pathlib import Path
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

EMBED_MODEL = "tongyi-embedding-vision-flash-2026-03-06"
EMBED_URL = ("https://ws-ti1x6kpmds87lygs.cn-beijing.maas.aliyuncs.com"
             "/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding")
CHAT_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions"


def embedding_request(body: dict, dimensions: int = 768) -> tuple[dict, list[str]]:
    if body.get("model", EMBED_MODEL) != EMBED_MODEL:
        raise ValueError("unconfigured embedding model")
    if body.get("dimensions", dimensions) != dimensions:
        raise ValueError("embedding dimension differs from the deployed index")
    texts = body.get("input")
    texts = [texts] if isinstance(texts, str) else texts
    if not isinstance(texts, list) or not texts or not all(isinstance(t, str) and t.strip() for t in texts):
        raise ValueError("input must be a nonempty text or list of nonempty texts")
    if body.get("encoding_format", "float") not in {"float", "base64"}:
        raise ValueError("unsupported embedding encoding_format")
    return {"model": EMBED_MODEL, "input": {"contents": [{"text": t} for t in texts]},
            "parameters": {"dimension": dimensions}}, texts


def embedding_response(native: dict, count: int, dimensions: int, encoding: str = "float") -> dict:
    entries = native.get("output", {}).get("embeddings", [])
    indexes: dict[int, list] = {}
    for entry in entries:
        index = entry.get("index", entry.get("text_index"))
        vector = entry.get("embedding")
        if (not isinstance(index, int) or index in indexes or not isinstance(vector, list)
                or len(vector) != dimensions or not all(isinstance(v, (int, float))
                and not isinstance(v, bool) and math.isfinite(v) for v in vector)):
            raise ValueError("invalid native embedding index, vector, or dimensions")
        indexes[index] = vector
    if set(indexes) != set(range(count)):
        raise ValueError("native embedding batch is incomplete")
    data = []
    for i in range(count):
        vector = indexes[i]
        if encoding == "base64":
            vector = base64.b64encode(struct.pack(f"<{dimensions}f", *vector)).decode("ascii")
        data.append({"object": "embedding", "index": i, "embedding": vector})
    # Tongyi reports its own fields; retain that raw usage rather than inventing
    # input/output attribution or charging unknown values as zero.
    return {"object": "list", "data": data, "model": EMBED_MODEL,
            "usage": native.get("usage"), "request_id": native.get("request_id")}


class Gateway:
    def __init__(self, journal: Path, *, chat_key: str, embedding_key: str,
                 chat_url: str = CHAT_URL, chat_model: str = "qwen3.8-flash",
                 chat_provider: str = "bailian-token-plan", dimensions: int = 768,
                 embedding_url: str = EMBED_URL, opener=urlopen):
        self.journal, self.chat_key, self.embedding_key = journal, chat_key, embedding_key
        self.chat_url, self.chat_model, self.chat_provider = chat_url, chat_model, chat_provider
        self.dimensions, self.embedding_url, self.opener = dimensions, embedding_url, opener
        self.lock = threading.Lock()

    def record(self, entry: dict) -> None:
        self.journal.parent.mkdir(parents=True, exist_ok=True)
        with self.lock:
            with self.journal.open("a") as out:
                out.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def call(self, path: str, body: dict) -> tuple[int, dict]:
        purpose = path.strip("/").split("/")[0]
        purpose = purpose if purpose in {"retain", "reflect", "consolidation", "mental-model"} else "unspecified"
        is_embed = path.endswith("/embeddings")
        if not is_embed and not path.endswith("/chat/completions"):
            return 404, {"error": {"message": "unsupported endpoint"}}
        entry = {"timestamp": time.time(), "component": "long_term_memory",
                 "operation": "embedding" if is_embed else purpose,
                 "provider": "bailian-workspace" if is_embed else self.chat_provider,
                 "requested_model": body.get("model"), "usage": None}
        start = time.monotonic()
        result = None
        try:
            if is_embed:
                payload, texts = embedding_request(body, self.dimensions)
                url, key = self.embedding_url, self.embedding_key
                entry["input_items"] = len(texts)
            else:
                if body.get("model") != self.chat_model:
                    raise ValueError("unconfigured generation model")
                if body.get("stream"):
                    raise ValueError("Hindsight gateway requires non-streaming generation")
                payload = dict(body)
                if self.chat_provider == "bailian-token-plan":
                    payload["enable_thinking"] = False
                url, key = self.chat_url, self.chat_key
            request = Request(url, data=json.dumps(payload).encode(), headers={
                "Authorization": "Bearer " + key, "Content-Type": "application/json"})
            with self.opener(request, timeout=180) as response:
                native = json.load(response)
                status = response.status
                entry["request_id"] = response.headers.get("x-request-id") or native.get("request_id") or native.get("id")
            entry.update(http_status=status, response_model=native.get("model"), usage=native.get("usage"))
            result = embedding_response(native, len(texts), self.dimensions, body.get("encoding_format", "float")) if is_embed else native
            if is_embed:
                entry.update(dimensions=self.dimensions, returned_items=len(result["data"]))
            return status, result
        except ValueError as exc:
            entry.update(http_status=400, error_type="invalid_protocol")
            return 400, {"error": {"message": str(exc)}}
        except HTTPError as exc:
            # Do not reflect provider bodies which can include input text/secrets.
            entry.update(http_status=exc.code, error_type="upstream_http_error",
                         request_id=exc.headers.get("x-request-id"))
            return exc.code, {"error": {"message": "memory provider HTTP error", "status": exc.code}}
        except Exception as exc:
            entry.update(http_status=502, error_type=type(exc).__name__)
            return 502, {"error": {"message": "memory provider unavailable", "type": type(exc).__name__}}
        finally:
            entry["elapsed_seconds"] = round(time.monotonic() - start, 3)
            try:
                self.record(entry)
            except OSError as exc:
                warning = {"error": "provider_usage_journal_unavailable", "error_type": type(exc).__name__,
                           "metering_status": "unknown", "do_not_retry_paid_request": True}
                if isinstance(result, dict):
                    result["clawspine_metering_warning"] = warning
                # systemd captures this concise warning; never include provider
                # body, prompt, credential, or exception text containing paths.
                try:
                    print(json.dumps(warning), file=sys.stderr, flush=True)
                except OSError:
                    pass


def serve(gateway: Gateway, port: int) -> None:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, result):
            raw = json.dumps(result).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            self.reply(200 if self.path == "/health" else 404,
                       {"status": "available", "kind": "provider_adapter", "cloud_checked": False})

        def do_POST(self):
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 8 * 1024 * 1024:
                    raise ValueError("invalid request size")
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError("object required")
                status, result = gateway.call(self.path, body)
                self.reply(status, result)
            except (ValueError, json.JSONDecodeError):
                self.reply(400, {"error": {"message": "invalid JSON request"}})
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8893)
    parser.add_argument("--journal", type=Path, required=True)
    parser.add_argument("--embedding-key-file", type=Path, required=True)
    parser.add_argument("--chat-key-env", default="BAILIAN_TOKEN_KEY")
    parser.add_argument("--chat-url", default=CHAT_URL)
    parser.add_argument("--chat-model", default="qwen3.8-flash")
    parser.add_argument("--chat-provider", default="bailian-token-plan")
    args = parser.parse_args()
    key = os.environ.get(args.chat_key_env, "")
    embedding_key = args.embedding_key_file.read_text().strip()
    if not key or not embedding_key:
        parser.error("configured provider credentials are missing")
    serve(Gateway(args.journal, chat_key=key, embedding_key=embedding_key,
                  chat_url=args.chat_url, chat_model=args.chat_model, chat_provider=args.chat_provider), args.port)


if __name__ == "__main__":
    main()
