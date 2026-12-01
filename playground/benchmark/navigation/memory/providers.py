"""Run-local cloud bindings; each process owns one episode and one language model."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import hashlib
import io
import json
import os
from pathlib import Path
import threading
import time
from types import SimpleNamespace

import httpx
import numpy as np
from PIL import Image

MODELS = ("qwen3.8-flash", "deepseek-v4.1-flash", "deepseek-flash")
EMBED_MODEL = "tongyi-embedding-vision-flash-2026-03-06"
EMBED_DIMENSION = 768
EMBED_BATCH_LIMIT = 20  # Provider's measured contents limit; see diagnostic52519.
LANGUAGE_BASE = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
EMBED_URL = "https://ws-ti1x6kpmds87lygs.cn-beijing.maas.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding"


def image_data(value):
    if isinstance(value, Image.Image):
        stream = io.BytesIO()
        value.convert("RGB").save(stream, format="JPEG", quality=90)
        data, mime = stream.getvalue(), "image/jpeg"
    else:
        data = Path(value).read_bytes()
        mime = "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"
    return "data:" + mime + ";base64," + base64.b64encode(data).decode()


class ProviderError(RuntimeError):
    pass


class CloudBindings:
    def __init__(self, model, state_dir, *, transport=None, timeout_seconds=45, enable_thinking=False):
        if model not in MODELS:
            raise ValueError("Unsupported experiment instance_model")
        self.model = model
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.ledger = self.state_dir / "provider_usage.jsonl"
        self.client = httpx.Client(transport=transport, follow_redirects=False)
        self.timeout_seconds = timeout_seconds
        self.enable_thinking = bool(enable_thinking)
        self.deadline = None
        self.cancelled = threading.Event()
        self.call_count = 0
        self.cache_hits = 0
        self.cache = {}
        self.detector = None
        self.model_violation = False
        self.dimension = EMBED_DIMENSION
        self.receipt = SimpleNamespace(to_json=self.embedding_receipt)

    def embedding_receipt(self):
        return {"module": EMBED_MODEL, "dimension": self.dimension,
                "backend": "bailian_native_multimodal", "cache_hits": self.cache_hits,
                "usage_ledger": str(self.ledger)}

    def check(self):
        if self.model_violation:
            raise ProviderError("ModelConfigurationViolation")
        if self.cancelled.is_set():
            raise ProviderError("RequestCancelled")
        if self.deadline is not None and time.monotonic() >= self.deadline:
            raise ProviderError("EpisodeDeadlineExceeded")

    def _key(self, embedding):
        key = os.environ.get("CLAWSPINE_EMBEDDING_API_KEY" if embedding else
                             "DEEPSEEK_API_KEY" if self.model == 'deepseek-flash' else "BAILIAN_TOKEN_KEY")
        if not key and embedding:
            name = os.environ.get("CLAWSPINE_EMBEDDING_API_KEY_FILE")
            if name:
                key = Path(name).read_text().strip()
        if not key:
            raise ProviderError("MissingEmbeddingCredential" if embedding else "MissingLanguageCredential")
        return key

    @contextmanager
    def _provider_permit(self, embedding, timeout):
        gate=os.environ.get('RSI_INFRA_PROVIDER_GATE_URL')
        if embedding or not gate:
            yield
            return
        headers={'Authorization':'Bearer '+os.environ['RSI_INFRA_PROVIDER_GATE_TOKEN'],
                 'x-infra-task-id':os.environ['RSI_INFRA_TASK_ID']}
        # A separate connection stays open for the real request lifetime. Closing
        # it releases the shared infra gate, including exceptions/cancellation.
        with httpx.Client(trust_env=False) as client:
            with client.stream('GET',gate+'/permit',headers=headers,timeout=max(.001,timeout)) as permit:
                if permit.status_code!=200:raise ProviderError('InfraProviderAdmissionFailed')
                if next(permit.iter_bytes(),None) is None:raise ProviderError('InfraProviderAdmissionClosed')
                yield

    def request(self, payload, *, role, embedding=False):
        self.check()
        direct = self.model == 'deepseek-flash' and not embedding
        url = EMBED_URL if embedding else ("https://api.deepseek.com/v1" if direct else LANGUAGE_BASE) + "/chat/completions"
        if direct:
            payload = {**payload, 'thinking': {'type': 'enabled' if self.enable_thinking else 'disabled'}}
            payload.pop('enable_thinking', None)
        headers = {"Authorization": "Bearer " + self._key(embedding)}
        for attempt in range(3):
            self.check()
            started = time.monotonic()
            remaining = self.timeout_seconds if self.deadline is None else min(self.timeout_seconds, self.deadline - started)
            row = {"role": role, "configured_model": payload["model"], "attempt": attempt + 1,
                   "instance_model": self.model, "provider": 'bailian-native' if embedding else 'deepseek-direct' if direct else 'bailian-token-plan',
                   "started_at_unix": time.time(), "status": "pending", "usage": None,
                   "input_bytes": len(json.dumps(payload).encode())}
            if embedding:
                items = payload.get("input", {}).get("contents", [])
                row["batch_size"] = len(items)
                row["image_items"] = sum("image" in item for item in items)
                row["text_items"] = sum("text" in item for item in items)
            retry_delay = None
            try:
                with self._provider_permit(embedding,remaining):
                    self.check()
                    remaining = self.timeout_seconds if self.deadline is None else min(self.timeout_seconds,self.deadline-time.monotonic())
                    response = self.client.post(url, json=payload, headers=headers, timeout=max(.001, remaining))
                row["http_status"] = response.status_code
                if response.status_code >= 400:
                    # Keep provider diagnostics private; never forward an error
                    # body, input image/text or credential into model context.
                    try:
                        error = response.json()
                        if isinstance(error.get("error"), dict):
                            error = error["error"]
                        message = str(error.get("message", ""))[:2000]
                        message = message.replace(headers["Authorization"][7:], "[redacted]")
                        detail = {"role": role, "http_status": response.status_code,
                                  "code": error.get("code"), "message": message,
                                  "request_id": error.get("request_id"),
                                  "batch_size": row.get("batch_size"),
                                  "image_items": row.get("image_items")}
                        with (self.ledger.parent / "provider-errors.private.jsonl").open("a") as stream:
                            stream.write(json.dumps(detail) + "\n")
                    except (ValueError, TypeError, AttributeError):
                        pass
                if response.status_code == 429 or response.status_code >= 500:
                    try:
                        retry_delay = min(float(response.headers.get("retry-after", 2 ** attempt)), 10)
                    except ValueError:
                        retry_delay = 2 ** attempt
                response.raise_for_status()
                data = response.json()
                row.update(status="ok", response_model=data.get("model"), usage=data.get("usage"),
                           request_id=data.get("request_id") or data.get("id"))
                if not embedding and data.get("model") != self.model:
                    row["status"] = "model_mismatch"
                    self.model_violation = True
                    raise ProviderError("ResponseModelMismatch")
                self.check()
                return data
            except (httpx.HTTPError, ValueError, ProviderError) as exc:
                row["status"] = type(exc).__name__ if row["status"] == "pending" else ("interrupted_after_response" if row["status"] == "ok" else row["status"])
                if isinstance(exc, httpx.TransportError):
                    retry_delay = 2 ** attempt
                if retry_delay is None or attempt == 2:
                    raise ProviderError(row["status"] + (":" + str(row["http_status"]) if "http_status" in row else "")) from None
            finally:
                self.call_count += 1
                row["elapsed_seconds"] = round(time.monotonic() - started, 4)
                with self.ledger.open("a") as stream:
                    stream.write(json.dumps(row, separators=(",", ":")) + "\n")
            if self.deadline is not None and time.monotonic() + retry_delay >= self.deadline:
                raise ProviderError("EpisodeDeadlineExceeded")
            if self.cancelled.wait(retry_delay):
                self.check()

    def _cached(self, operation, payload, invoke):
        self.check()
        key = (operation, hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest())
        if key in self.cache:
            self.cache_hits += 1
            return self.cache[key]
        value = invoke()
        self.cache[key] = value
        return value

    def encode(self, values):
        contents = [{"text": item} if isinstance(item, str) else
                    {"image": image_data(item["image"])} if "image" in item else {"text": item["text"]}
                    for item in values]
        if not contents:
            return np.empty((0, self.dimension), dtype=np.float32)
        # Cache each item, batch the misses. Never reuse a cache across episodes.
        keys = [hashlib.sha256(json.dumps(item, sort_keys=True).encode()).hexdigest() for item in contents]
        missing = list(dict.fromkeys(key for key in keys if (EMBED_MODEL, key) not in self.cache))
        self.cache_hits += len(keys) - len(missing)
        by_key = dict(zip(keys, contents))
        for start in range(0, len(missing), EMBED_BATCH_LIMIT):
            batch = missing[start:start + EMBED_BATCH_LIMIT]
            payload = {"model": EMBED_MODEL, "input": {"contents": [by_key[key] for key in batch]},
                       "parameters": {"dimension": self.dimension}}
            data = self.request(payload, role="memory.embedding", embedding=True)
            rows = data.get("output", {}).get("embeddings", [])
            if len(rows) != len(batch):
                raise ProviderError("EmbeddingCountMismatch")
            rows = sorted(rows, key=lambda row: row.get("index", row.get("text_index", 0)))
            vectors = np.asarray([row["embedding"] for row in rows], dtype=np.float32)
            if vectors.shape != (len(batch), self.dimension) or not np.isfinite(vectors).all():
                raise ProviderError("EmbeddingDimensionOrValueMismatch")
            norm = np.linalg.norm(vectors, axis=1, keepdims=True)
            if np.any(norm < 1e-8):
                raise ProviderError("ZeroEmbedding")
            vectors /= norm
            self.cache.update({(EMBED_MODEL, key): vector for key, vector in zip(batch, vectors)})
        return np.asarray([self.cache[(EMBED_MODEL, key)] for key in keys])

    def generate(self, prompt, *, images=(), schema=None, max_tokens=384, role="memory.parser"):
        content = [{"type": "text", "text": prompt}]
        content.extend({"type": "image_url", "image_url": {"url": image_data(path)}} for path in images)
        if schema:
            content[0]["text"] += "\nReturn only a JSON object matching this schema:\n" + json.dumps(schema)
        payload = {"model": self.model, "messages": [{"role": "user", "content": content}],
                   "temperature": 0, "enable_thinking": self.enable_thinking, "max_tokens": max_tokens}
        if schema:
            payload["response_format"] = {"type": "json_object"}
        started = time.monotonic()
        calls_before = self.call_count
        data = self._cached(role, payload, lambda: self.request(payload, role=role))
        result = SimpleNamespace(text=data["choices"][0]["message"]["content"], model=data["model"],
                                 usage=data.get("usage") if self.call_count != calls_before else {},
                                 latency_seconds=time.monotonic() - started)
        if schema:
            import jsonschema
            jsonschema.validate(json.loads(result.text), schema)
        return result

    def describe(self, images, prompt, *, options=None, response_schema=None):
        return self.generate(prompt, images=images, schema=response_schema,
                             max_tokens=(options or {}).get("max_tokens", 128), role="memory.captioner")

    def close(self):
        self.client.close()


_active = None


def bind(runtime):
    global _active
    if _active is not None and _active is not runtime:
        raise RuntimeError("One memory instance per process; start a new process to switch model or episode")
    _active = runtime


def runtime():
    if _active is None:
        raise RuntimeError("Memory runtime is not initialized")
    return _active


def load_embedder():
    return runtime()


def instance_describer(**_options):
    return runtime()


class CachedDetector:
    def __init__(self, detector):
        self.detector = detector
        self.receipt = detector.receipt
        self.cache = {}

    def predict(self, image, **kwargs):
        runtime().check()
        key = hashlib.sha256(image.tobytes()).hexdigest()
        if key not in self.cache:
            # CPU copies avoid retaining all masks on the simulator's GPU.
            self.cache[key] = [item.cpu() for item in self.detector.predict(image, **kwargs)]
        return self.cache[key]


def load_detector():
    active = runtime()
    if active.detector is None:
        from spatial_memory_evaluation.shared_modules import load_yoloe
        active.detector = CachedDetector(load_yoloe(device=os.environ.get("CLAWSPINE_DETECTOR_DEVICE", "cuda:0")))
    return active.detector
