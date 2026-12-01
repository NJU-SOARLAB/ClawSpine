import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  DASHSCOPE_QWEN_ENDPOINT,
  DASHSCOPE_QWEN_MODEL,
  QWEN_TOKEN_PLAN_KEY_ENV,
  runQwenOpenAiCanary,
} from "../scripts/ai/qwen_openai_canary.mjs";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = resolve(repoDir, "scripts/ai/qwen_openai_canary.mjs");

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** One catalog answer plus a forced tool call per request, in canary order. */
function stubFetch(requests, { models = [DASHSCOPE_QWEN_MODEL], toolOverrides = {} } = {}) {
  return async (url, init) => {
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    requests.push({ url, init, body });
    if (url.endsWith("/models")) return jsonResponse({ data: models.map((id) => ({ id })) });
    const name = body?.tools?.[0]?.function?.name;
    const argumentsJson = toolOverrides[name] ?? (name === "safety_verdict"
      ? JSON.stringify({
        auditId: "clawspine-safety-canary",
        verdict: "allow",
        reason: "sensors nominal",
        risk: "low",
      })
      : JSON.stringify({ status: "ok" }));
    return jsonResponse({
      choices: [{
        message: {
          tool_calls: [{ type: "function", function: { name, arguments: argumentsJson } }],
        },
      }],
    });
  };
}

test("the route and model are the single DashScope OpenAI-compatible pair", () => {
  assert.equal(DASHSCOPE_QWEN_ENDPOINT, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(DASHSCOPE_QWEN_MODEL, "qwen3.6-27b");
  assert.equal(QWEN_TOKEN_PLAN_KEY_ENV, "QWEN_TOKEN_PLAN_CN_API_KEY");
});

test("probes the catalog and both forced tool calls without exposing the key", async () => {
  const secret = "sentinel-canary-credential-value";
  const requests = [];
  const result = await runQwenOpenAiCanary({ token: secret, fetchImpl: stubFetch(requests) });

  assert.equal(result.ok, true);
  assert.equal(result.endpoint, DASHSCOPE_QWEN_ENDPOINT);
  assert.deepEqual(result.models, [DASHSCOPE_QWEN_MODEL]);
  assert.deepEqual(
    result.checks.map(({ purpose }) => purpose),
    ["reasoning-tool", "fast-safety-tool"],
  );
  for (const { durationMs } of result.checks) {
    assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
  }

  // Catalog first, then the generic tool canary, then the safety verdict.
  assert.equal(requests.length, 3);
  assert.ok(requests[0].url.endsWith("/models"));
  assert.equal(requests[1].body.tools[0].function.name, "clawspine_model_canary");
  assert.equal(requests[2].body.tools[0].function.name, "safety_verdict");
  for (const request of requests) {
    assert.equal(request.body?.model ?? DASHSCOPE_QWEN_MODEL, DASHSCOPE_QWEN_MODEL);
  }

  // The credential travels only in the Authorization header, never in a body,
  // a URL, or the emitted receipt.
  const serialized = JSON.stringify({ result, bodies: requests.map(({ body }) => body) });
  assert.equal(serialized.includes(secret), false);
  for (const { url, init } of requests) {
    assert.equal(url.includes(secret), false);
    assert.equal(init.headers.authorization, `Bearer ${secret}`);
  }
});

test("both tool calls are forced, single, and non-thinking", async () => {
  const requests = [];
  await runQwenOpenAiCanary({ token: "token", fetchImpl: stubFetch(requests) });
  for (const request of requests.slice(1)) {
    const { body } = request;
    assert.equal(body.tool_choice.type, "function");
    assert.equal(body.tool_choice.function.name, body.tools[0].function.name);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.enable_thinking, false);
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0);
  }
});

test("an absent model fails closed instead of falling back", async () => {
  await assert.rejects(
    runQwenOpenAiCanary({ token: "token", fetchImpl: stubFetch([], { models: ["qwen-plus"] }) }),
    new RegExp(`required model ${DASHSCOPE_QWEN_MODEL.replace(/[.]/gu, "[.]")} is unavailable`, "u"),
  );
});

test("a malformed or blocking safety verdict fails closed", async () => {
  await assert.rejects(
    runQwenOpenAiCanary({
      token: "token",
      fetchImpl: stubFetch([], { toolOverrides: { safety_verdict: "{not json" } }),
    }),
    /malformed safety_verdict arguments/u,
  );
  await assert.rejects(
    runQwenOpenAiCanary({
      token: "token",
      fetchImpl: stubFetch([], {
        toolOverrides: {
          safety_verdict: JSON.stringify({
            auditId: "wrong-audit",
            verdict: "allow",
            reason: "mismatched correlation",
            risk: "low",
          }),
        },
      }),
    }),
    /invalid safety_verdict/u,
  );
});

test("an HTTP failure never includes the supplied credential or response body", async () => {
  const secret = "another-sentinel-credential";
  const fetchImpl = async () => jsonResponse({ error: { message: `leaked ${secret}` } }, 401);
  await assert.rejects(
    runQwenOpenAiCanary({ token: secret, fetchImpl }),
    (error) => {
      assert.match(error.message, /failed with HTTP 401/u);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
});

test("the CLI requires only the named environment reference", () => {
  const env = { ...process.env };
  delete env[QWEN_TOKEN_PLAN_KEY_ENV];
  const missing = spawnSync(process.execPath, [helper], { env, encoding: "utf8", timeout: 20_000 });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, new RegExp(`missing credential reference ${QWEN_TOKEN_PLAN_KEY_ENV}`, "u"));
  assert.equal(missing.stdout, "");
});
