"""Optional httpx transport for independent provider measurements.

This parameterized example descends from the external 2026-09-29 provider probe.
It is not the frozen source used to produce that probe's results. Differences:
routes/credentials/thinking options are explicit configuration, the public PNG
is encoded with the standard library, and httpx is imported only for a live call.
The request fixture, streaming ledger fields and tool validation are preserved.
Idle keepalive connections default to 32 independently of the in-flight limit,
following a separate measured client-configuration comparison.
No infrastructure-core dependency or benchmark route is changed.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import time
from typing import Any, Mapping
from urllib.parse import urlsplit
import zlib


TOOL = {
    "type": "function",
    "function": {
        "name": "report_observation",
        "description": (
            "Report the visible simple colored marker. This reports a fixture "
            "observation and does not actuate a robot."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "color": {"type": "string", "enum": ["red", "blue", "green", "unknown"]},
                "shape": {"type": "string", "enum": ["square", "circle", "triangle", "unknown"]},
            },
            "required": ["color", "shape"],
            "additionalProperties": False,
        },
    },
}


def load_routes(filename: str | Path) -> dict[str, dict[str, Any]]:
    """Read endpoint and credential references; inline credential values are rejected."""
    path = Path(filename).resolve()
    document = json.loads(path.read_text())
    items = document.get("routes") if isinstance(document, dict) and set(document) == {"routes"} else None
    if not isinstance(items, list) or not items:
        raise ValueError("routes configuration must contain a nonempty routes array")
    result = {}
    allowed = {"id", "model", "base_url", "credential_env", "credential_file", "request_options"}
    reserved = {"model", "messages", "tools", "tool_choice", "max_tokens", "temperature", "stream", "stream_options"}
    for item in items:
        if not isinstance(item, dict) or set(item) - allowed:
            raise ValueError("route fields must be configuration references, not inline credentials")
        route = dict(item)
        for key in ("id", "model", "base_url", "credential_env"):
            if not isinstance(route.get(key), str) or not route[key].strip():
                raise ValueError("each route requires id, model, base_url and credential_env strings")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", route["id"]):
            raise ValueError("route id must contain only letters, digits, underscores or hyphens")
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", route["credential_env"]):
            raise ValueError("credential_env must be an environment variable name")
        address = urlsplit(route["base_url"])
        if address.scheme not in {"http", "https"} or not address.netloc or address.username or address.password or address.query or address.fragment:
            raise ValueError("base_url must be an HTTP(S) API root without credentials, query or fragment")
        route["base_url"] = route["base_url"].rstrip("/")
        if route["id"] in result:
            raise ValueError("duplicate route id: " + route["id"])
        if "credential_file" in route:
            if not isinstance(route["credential_file"], str) or not route["credential_file"]:
                raise ValueError("credential_file must be a nonempty path")
            source = Path(route["credential_file"]).expanduser()
            route["credential_file"] = str(source if source.is_absolute() else path.parent / source)
        options = route.setdefault("request_options", {})
        if not isinstance(options, dict) or set(options) - {"thinking", "enable_thinking"} or set(options) & reserved:
            raise ValueError("request_options supports only thinking and enable_thinking")
        if "enable_thinking" in options and not isinstance(options["enable_thinking"], bool):
            raise ValueError("enable_thinking must be boolean")
        if "thinking" in options and (
            not isinstance(options["thinking"], dict)
            or set(options["thinking"]) != {"type"}
            or options["thinking"]["type"] not in {"enabled", "disabled", "adaptive"}
        ):
            raise ValueError("thinking must contain a supported type string")
        result[route["id"]] = route
    return result


def credential(route: Mapping[str, Any]) -> str:
    value = os.environ.get(route["credential_env"])
    if not value and route.get("credential_file"):
        value = Path(route["credential_file"]).read_text().strip()
    if not value:
        raise ValueError("credential unavailable for environment variable " + route["credential_env"])
    return value


def fixture_image() -> bytes:
    """Generate a public 224x224 red square on white without an image dependency."""
    def chunk(kind: bytes, content: bytes) -> bytes:
        return struct.pack(">I", len(content)) + kind + content + struct.pack(">I", zlib.crc32(kind + content) & 0xFFFFFFFF)

    pixels = bytearray()
    for y in range(224):
        pixels.append(0)  # PNG row filter: none.
        for x in range(224):
            pixels.extend((255, 0, 0) if 65 <= x <= 160 and 65 <= y <= 160 else (255, 255, 255))
    header = struct.pack(">IIBBBBB", 224, 224, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(bytes(pixels))) + chunk(b"IEND", b"")


def history(lines: int) -> str:
    return "\n".join(
        f"Observation {i:04d}: camera faces corridor segment {i % 17}; visible floor is gray, doorway is open, "
        f"nearest wall lies ahead; previous action rotated left by {10 + (i % 7) * 5} degrees. "
        "This is synthetic historical context, not current image."
        for i in range(lines)
    )


def make_payload(route: Mapping[str, Any], image_bytes: bytes, context: str = "", sample_id: Any = 0, max_tokens: int = 128) -> dict:
    mime = "image/png" if image_bytes.startswith(b"\x89PNG") else "image/jpeg"
    payload = {
        "model": route["model"],
        "messages": [
            {"role": "system", "content": "Read the supplied current image and return exactly one report_observation tool call."},
            {"role": "user", "content": [
                {"type": "text", "text": f"Public synthetic infra fixture {sample_id}. Inspect only the current image, then call report_observation with the marker color and shape. Do not narrate. Historical records below are irrelevant to the current image.\n" + context},
                {"type": "image_url", "image_url": {"url": "data:" + mime + ";base64," + base64.b64encode(image_bytes).decode()}},
            ]},
        ],
        "tools": [TOOL],
        "tool_choice": {"type": "function", "function": {"name": "report_observation"}},
        "max_tokens": max_tokens,
        "temperature": 0,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    payload.update(route.get("request_options", {}))
    return payload


class AsyncProvider:
    """One reusable connection pool. No automatic retries or stored prompt/response text.

    A supplied ``client`` and ``credential_value`` allow CPU-only fake-client tests.
    The caller owns an injected client's lifecycle. Live use lazily requires httpx.
    """

    def __init__(self, route: Mapping[str, Any], timeout: float = 120, connections: int = 64, *, max_keepalive_connections: int = 32, client=None, credential_value: str | None = None):
        if connections < 1 or max_keepalive_connections < 0:
            raise ValueError("connections must be positive and max_keepalive_connections nonnegative")
        self.spec = dict(route)
        self.route = self.spec["id"]
        self.max_connections = connections
        self.max_keepalive_connections = min(connections, max_keepalive_connections)
        self._key = credential_value if credential_value is not None else credential(route)
        self._owns_client = client is None
        if client is None:
            try:
                import httpx
            except ImportError as exc:
                raise RuntimeError("Live provider probing requires the optional httpx package") from exc
            client = httpx.AsyncClient(
                timeout=httpx.Timeout(timeout),
                limits=httpx.Limits(max_connections=connections, max_keepalive_connections=self.max_keepalive_connections),
                follow_redirects=False,
            )
        self.client = client

    async def close(self):
        if self._owns_client:
            await self.client.aclose()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()

    async def call(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        wire = json.dumps(payload, separators=(",", ":")).encode()
        start = time.perf_counter()
        row = {
            "route": self.route, "endpoint": self.spec["base_url"] + "/chat/completions",
            "configured_model": self.spec["model"], "started_at_unix": time.time(),
            "payload_bytes": len(wire), "payload_sha256": hashlib.sha256(wire).hexdigest(),
            "status": None, "usage": {}, "returned_models": [], "first_content_s": None,
            "tool_name": None, "tool_arguments_valid": False, "marker_correct": False, "retry_count": 0,
            "connection_pool_max": self.max_connections, "connection_pool_keepalive": self.max_keepalive_connections,
        }
        parts: dict[int, dict[str, str]] = {}
        content_characters = 0
        finished = []
        try:
            async with self.client.stream(
                "POST", row["endpoint"], content=wire,
                headers={"Authorization": "Bearer " + self._key, "Content-Type": "application/json"},
            ) as response:
                row["status"] = response.status_code
                row["headers_s"] = time.perf_counter() - start
                for name in ("retry-after", "x-request-id", "x-dashscope-request-id", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests"):
                    if name in response.headers and self._key not in response.headers[name]:
                        row[name] = response.headers[name]
                if response.status_code != 200:
                    raw = await response.aread()
                    try:
                        error = json.loads(raw).get("error", {})
                        if isinstance(error, dict):
                            for field in ("code", "type"):
                                value = error.get(field)
                                if isinstance(value, (str, int)) and self._key not in str(value):
                                    row["error_" + field] = value
                    except (ValueError, AttributeError):
                        row["error_body_sha256"] = hashlib.sha256(raw).hexdigest()
                else:
                    async for line in response.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        value = line[5:].strip()
                        if value == "[DONE]":
                            continue
                        try:
                            data = json.loads(value)
                        except ValueError:
                            continue
                        if data.get("model") and data["model"] not in row["returned_models"]:
                            row["returned_models"].append(data["model"])
                        if data.get("usage"):
                            row["usage"] = data["usage"]
                        for choice in data.get("choices", []):
                            delta = choice.get("delta") or {}
                            if (delta.get("content") or delta.get("tool_calls") or delta.get("reasoning_content")) and row["first_content_s"] is None:
                                row["first_content_s"] = time.perf_counter() - start
                            content_characters += len(delta.get("content") or "")
                            if choice.get("finish_reason"):
                                finished.append(choice["finish_reason"])
                            for tool in delta.get("tool_calls", []):
                                part = parts.setdefault(tool.get("index", 0), {"name": "", "arguments": ""})
                                function = tool.get("function") or {}
                                part["name"] += function.get("name") or ""
                                part["arguments"] += function.get("arguments") or ""
            row["finish_reasons"] = finished
            row["tool_count"] = len(parts)
            if len(parts) == 1:
                part = next(iter(parts.values()))
                row["tool_name"] = part["name"]
                try:
                    arguments = json.loads(part["arguments"])
                    row["tool_arguments_valid"] = (
                        part["name"] == "report_observation" and isinstance(arguments, dict)
                        and set(arguments) == {"color", "shape"}
                        and arguments["color"] in {"red", "blue", "green", "unknown"}
                        and arguments["shape"] in {"square", "circle", "triangle", "unknown"}
                    )
                    row["marker_correct"] = row["tool_arguments_valid"] and arguments == {"color": "red", "shape": "square"}
                except (ValueError, TypeError):
                    pass
            row["content_characters"] = content_characters
        except Exception as exc:
            row["exception"] = type(exc).__name__
        row["latency_s"] = time.perf_counter() - start
        return row
