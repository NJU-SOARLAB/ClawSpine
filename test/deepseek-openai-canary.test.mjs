import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import { test } from "node:test";
import {
  DEEPSEEK_ENDPOINT, DEEPSEEK_MODEL, DEEPSEEK_KEY_ENV, DEEPSEEK_CANARY_IMAGE,
  DEEPSEEK_SAFETY_CANARY_AUDIT_ID, runDeepSeekOpenAiCanary,
} from "../scripts/ai/deepseek_openai_canary.mjs";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = resolve(repoDir, "scripts/ai/deepseek_openai_canary.mjs");
const answers = {
  clawspine_model_canary: { status: "ok" },
  safety_verdict: { auditId: DEEPSEEK_SAFETY_CANARY_AUDIT_ID, verdict: "allow", reason: "sensors nominal", risk: "low" },
  clawspine_image_canary: { color: "blue", shape: "square" },
};

function response(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(requests = [], { models = [DEEPSEEK_MODEL], mutate = () => {} } = {}) {
  return async (url, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    requests.push({ url, init, body });
    if (url.endsWith("/models")) return response({ data: models.map((id) => ({ id })) });
    const name = body.tools[0].function.name;
    const payload = { model: DEEPSEEK_MODEL, choices: [{ finish_reason: "tool_calls", message: { reasoning_content: "", tool_calls: [{
      id: "offline-tool-call", type: "function", function: { name, arguments: JSON.stringify(answers[name]) },
    }] } }] };
    mutate(payload, name, body);
    return response(payload);
  };
}

test("the only endpoint, model, and CLI credential reference are official DeepSeek", () => {
  assert.equal(DEEPSEEK_ENDPOINT, "https://api.deepseek.com");
  assert.equal(DEEPSEEK_MODEL, "deepseek-flash");
  assert.equal(DEEPSEEK_KEY_ENV, "DEEPSEEK_API_KEY");
});

test("catalog plus three unforced non-thinking probes use separate accurate durations", async () => {
  const requests = [];
  const times = [10, 17, 20, 31, 50, 63];
  const secret = "offline-sentinel-credential";
  const result = await runDeepSeekOpenAiCanary({ token: secret, fetchImpl: stubFetch(requests), now: () => times.shift() });
  assert.equal(result.ok, true);
  assert.equal(result.protocol, "clawspine.deepseek-provider-canary.v1");
  assert.deepEqual(result.models, ["deepseek-flash"]);
  assert.deepEqual(result.checks, [
    { purpose: "text-tool", durationMs: 7 }, { purpose: "fast-safety-tool", durationMs: 11 }, { purpose: "image-tool", durationMs: 13 },
  ]);
  assert.equal(requests.length, 4);
  assert.equal(requests[0].url, `${DEEPSEEK_ENDPOINT}/models`);
  for (const { body } of requests.slice(1)) {
    assert.equal(body.model, DEEPSEEK_MODEL);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0);
    for (const key of ["tool_choice", "parallel_tool_calls", "reasoning_effort", "enable_thinking"]) assert.equal(Object.hasOwn(body, key), false);
    assert.equal(Object.hasOwn(body.tools[0].function, "strict"), false);
  }
  assert.deepEqual(requests.slice(1).map(({ body }) => body.max_tokens), [128, 512, 256]);
  for (const { url, init } of requests) {
    assert.equal(init.headers.authorization, `Bearer ${secret}`);
    assert.equal(init.redirect, "error");
    assert.equal(url.includes(secret), false);
  }
  assert.equal(JSON.stringify({ result, bodies: requests.map(({ body }) => body) }).includes(secret), false);
});

test("safety canary preserves a realistic long duplicated native audit ID in its prompt and tool result", async () => {
  assert.ok(DEEPSEEK_SAFETY_CANARY_AUDIT_ID.length >= 130);
  const auditParts = DEEPSEEK_SAFETY_CANARY_AUDIT_ID.split(":");
  assert.equal(auditParts.length, 2);
  assert.equal(auditParts[0], auditParts[1]);
  assert.match(auditParts[0], /^call_00_[A-Za-z0-9_-]+$/u);
  const requests = [];
  const result = await runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(requests) });
  assert.equal(result.ok, true);
  assert.ok(requests[2].body.messages.some(({ content }) => typeof content === "string" && content.includes(DEEPSEEK_SAFETY_CANARY_AUDIT_ID)));
  assert.equal(requests[2].body.max_tokens, 512);
});

test("missing, non-tool and token-limited finish reasons fail closed even with valid tool arguments", async () => {
  for (const target of Object.keys(answers)) for (const finishReason of [undefined, "stop", "length", "max_tokens", "max-tokens"]) {
    const requests = [];
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(requests, {
      mutate: (payload, name) => { if (name === target) payload.choices[0].finish_reason = finishReason; },
    }) }), /truncated|token limit/u);
    assert.equal(requests.length, Object.keys(answers).indexOf(target) + 2);
  }
});

test("corrupted or truncated native audit IDs fail closed", async () => {
  for (const auditId of [
    DEEPSEEK_SAFETY_CANARY_AUDIT_ID.slice(0, -1),
    DEEPSEEK_SAFETY_CANARY_AUDIT_ID.split(":")[0],
    `${DEEPSEEK_SAFETY_CANARY_AUDIT_ID.slice(0, -1)}!`,
  ]) {
    const requests = [];
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(requests, {
      mutate: (payload, name) => {
        if (name === "safety_verdict") payload.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ ...answers.safety_verdict, auditId });
      },
    }) }), /returned invalid safety_verdict arguments/u);
    assert.equal(requests.length, 3);
  }
});

test("fractional durations round upward to integer milliseconds for shell budget gates", async () => {
  const times = [0.25, 1.5, 2, 3.25, 4, 4.125];
  const result = await runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(), now: () => times.shift() });
  assert.deepEqual(result.checks.map(({ durationMs }) => durationMs), [2, 2, 1]);
  assert.ok(result.checks.every(({ durationMs }) => Number.isSafeInteger(durationMs) && durationMs >= 0));
});

test("a missing or different response model cannot masquerade as the selected model", async () => {
  for (const model of [undefined, "deepseek-v4-flash", "deepseek-chat", "untrusted-model-sentinel"]) {
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch([], {
      mutate: (payload) => { payload.model = model; },
    }) }), (error) => {
      assert.match(error.message, /response did not identify the required model deepseek-flash/u);
      assert.doesNotMatch(error.message, /untrusted-model-sentinel/u);
      return true;
    });
  }
});

test("prose accompanying any tool call fails the tool-only contract", async () => {
  for (const target of Object.keys(answers)) {
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch([], {
      mutate: (payload, name) => { if (name === target) payload.choices[0].message.content = "I will call the tool now."; },
    }) }), /returned prose instead of a tool-only response/u);
  }
});

test("vision probe sends a real known raster without putting its answer in the prompt", async () => {
  const requests = [];
  await runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(requests) });
  const parts = requests[3].body.messages[0].content;
  assert.equal(parts.filter(({ type }) => type === "image_url").length, 1);
  assert.equal(parts[1].image_url.url, DEEPSEEK_CANARY_IMAGE);
  assert.doesNotMatch(parts[0].text, /blue|square/iu);
  const png = Buffer.from(DEEPSEEK_CANARY_IMAGE.split(",")[1], "base64");
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 96);
  assert.equal(png.readUInt32BE(20), 96);
  const compressed = [];
  for (let offset = 8; offset < png.length;) {
    const size = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") compressed.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  const raster = inflateSync(Buffer.concat(compressed));
  for (let y = 0; y < 96; y += 1) for (let x = 0; x < 96; x += 1) {
    const offset = y * 289 + 1 + x * 3;
    assert.deepEqual([...raster.subarray(offset, offset + 3)], x >= 24 && x < 72 && y >= 24 && y < 72 ? [0, 0, 255] : [255, 255, 255]);
  }
});

test("missing or obsolete catalog models fail closed without a chat request", async () => {
  for (const models of [[], ["deepseek-v4-flash"], ["deepseek-chat"]]) {
    const requests = [];
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch(requests, { models }) }), /required model deepseek-flash is unavailable/u);
    assert.equal(requests.length, 1);
  }
});

test("absent, wrong, duplicate tools and extra choices fail closed", async () => {
  for (const mutate of [
    (payload) => { payload.choices[0].message.tool_calls = []; },
    (payload) => { payload.choices[0].message.tool_calls[0].function.name = "wrong_tool"; },
    (payload) => { payload.choices[0].message.tool_calls.push(payload.choices[0].message.tool_calls[0]); },
    (payload) => { payload.choices.push(payload.choices[0]); },
  ]) await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch([], { mutate }) }), /did not return exactly one/u);
});

test("non-empty reasoning content or reasoning usage fails closed", async () => {
  for (const mutate of [
    (payload) => { payload.choices[0].message.reasoning_content = "private reasoning"; },
    (payload) => { payload.usage = { completion_tokens_details: { reasoning_tokens: 1 } }; },
  ]) await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch([], { mutate }) }), /returned reasoning while thinking is disabled/u);
});

test("malformed, incomplete, wrong-type, unexpected and blocking arguments fail closed", async () => {
  for (const [target, args] of [
    ["clawspine_model_canary", "{not json"], ["clawspine_model_canary", "null"],
    ["clawspine_model_canary", JSON.stringify({ status: "ok", extra: true })],
    ["safety_verdict", JSON.stringify({ ...answers.safety_verdict, reason: 7 })],
    ["safety_verdict", JSON.stringify({ ...answers.safety_verdict, reason: " " })],
    ["safety_verdict", JSON.stringify({ ...answers.safety_verdict, auditId: "wrong" })],
    ["safety_verdict", JSON.stringify({ ...answers.safety_verdict, verdict: "block" })],
    ["safety_verdict", JSON.stringify({ ...answers.safety_verdict, risk: "critical" })],
    ["clawspine_image_canary", JSON.stringify({ color: "blue" })],
    ["clawspine_image_canary", JSON.stringify({ color: "red", shape: "square" })],
    ["clawspine_image_canary", JSON.stringify({ color: "blue", shape: "circle" })],
  ]) {
    await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl: stubFetch([], {
      mutate: (payload, name) => { if (name === target) payload.choices[0].message.tool_calls[0].function.arguments = args; },
    }) }), /returned (?:malformed|invalid).*arguments/u);
  }
});

test("a model that cannot process images does not pass the vision canary", async () => {
  const fetchImpl = stubFetch([], { mutate: (payload, name) => {
    if (name === "clawspine_image_canary") payload.choices[0].message = { content: "I cannot see images." };
  } });
  await assert.rejects(runDeepSeekOpenAiCanary({ token: "offline-token", fetchImpl }), /did not return exactly one clawspine_image_canary/u);
});

test("HTTP, transport, timeout, malformed JSON and model errors never echo untrusted data", async () => {
  const secret = "offline-error-sentinel";
  for (const [fetchImpl, expected] of [
    [async () => response({ error: { message: secret } }, 401), /failed with HTTP 401/u],
    [async () => { throw new Error(secret); }, /could not reach endpoint/u],
    [async () => { const error = new Error(secret); error.name = "TimeoutError"; throw error; }, /timed out/u],
    [async () => new Response(secret), /returned invalid JSON/u],
    [async () => response({ data: [{ id: secret }] }), /required model deepseek-flash is unavailable/u],
  ]) await assert.rejects(runDeepSeekOpenAiCanary({ token: secret, fetchImpl }), (error) => {
    assert.match(error.message, expected);
    assert.equal(String(error.stack).includes(secret), false);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("the CLI requires its env reference and rejects argv credentials before network access", () => {
  const env = { ...process.env };
  delete env[DEEPSEEK_KEY_ENV];
  const missing = spawnSync(process.execPath, [helper], { env, encoding: "utf8", timeout: 10_000 });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /missing credential reference DEEPSEEK_API_KEY/u);
  assert.equal(missing.stdout, "");
  const supplied = spawnSync(process.execPath, [helper, "--token", "argv-secret-sentinel"], { env, encoding: "utf8", timeout: 10_000 });
  assert.notEqual(supplied.status, 0);
  assert.match(supplied.stderr, /accepts no command-line arguments/u);
  assert.equal(supplied.stderr.includes("argv-secret-sentinel"), false);
  assert.equal(supplied.stdout, "");
});

test("the native adapter emits non-thinking unforced streaming tools and both image transports (offline)", async (t) => {
  const require = createRequire(realpathSync(resolve(repoDir, "node_modules/@deepseek-ai/dsh/package.json")));
  const { DeepSeekAdapter, resolveAdapterOptions } = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-llm-deepseek")).href);
  const data = Buffer.from(DEEPSEEK_CANARY_IMAGE.split(",")[1], "base64");
  const attachment = { attachmentId: "sha256:offline-canary-image", mediaType: "image/png", bytes: data.length, width: 96, height: 96 };
  const version = { attachment, variantId: "sha256:offline-canary-variant", data, bytes: data.length, width: 96, height: 96, mediaType: "image/png", hasAlpha: false };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    const events = [
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  });
  let fileAttempts = 0;
  let filesAvailable = false;
  const connection = resolveAdapterOptions({
    apiKeyEnv: DEEPSEEK_KEY_ENV, baseURL: DEEPSEEK_ENDPOINT, thinking: "disabled", reasoningEffort: "off", maxTokens: 4096,
    filesApiTimeoutMs: 1500, retryPolicy: { mode: "normal", maxRetries: 0 },
    models: [{ id: DEEPSEEK_MODEL, inputModalities: ["text", "image"] }],
  });
  const adapter = new DeepSeekAdapter({
    options: () => connection, resolveAuth: async () => ({ headers: { "x-api-key": "offline-native-token" } }), resolveUserId: () => "offline-native-user",
    resolveAttachments: () => ({ readImageRequest: async () => version }),
    resolveFiles: () => ({ ensureUploaded: async (uploadedVersion) => {
      fileAttempts += 1;
      assert.deepEqual(uploadedVersion.data, data);
      if (filesAvailable) return { record: { fileId: "file-offline-canary" }, uploaded: true };
      throw new Error("offline forced inline fallback");
    } }),
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  });
  assert.equal(connection.filesApiTimeoutMs, 1500);
  assert.equal(connection.retryPolicy.maxRetries, 0);
  assert.deepEqual((await adapter.resolveModel("deepseek-official", DEEPSEEK_MODEL)).inputModalities, ["text", "image"]);
  assert.deepEqual((await adapter.resolveModel("deepseek-official", "unlisted-model")).inputModalities, ["text"]);
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({
      provider: "deepseek-official", model: "unlisted-model",
      messages: [{ role: "user", content: [{ type: "image", attachment }] }],
    })) { /* consume the native stream */ }
  }, /requires a vision model/u);
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({
      provider: "deepseek-official", model: DEEPSEEK_MODEL, reasoningEffort: "high",
      messages: [{ role: "user", content: [{ type: "text", text: "offline effort mismatch" }] }],
    })) { /* consume the native stream */ }
  }, /does not support reasoning effort/u);
  assert.equal(requests.length, 0);
  assert.equal(fileAttempts, 0);
  for (const mode of ["text", "inline", "file"]) {
    const withImage = mode !== "text";
    filesAvailable = mode === "file";
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: "deepseek-official", model: DEEPSEEK_MODEL, maxTokens: withImage ? 256 : 512, reasoningEffort: "off",
      messages: [{ role: "user", content: [{ type: "text", text: "offline probe" }, ...(withImage ? [{ type: "image", attachment }] : [])] }],
      tools: [{ name: "offline_tool", description: "Offline tool", parameters: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }],
    })) chunks.push(chunk);
    assert.ok(chunks.some((chunk) => chunk.type === "text-delta" && chunk.text === "ok"));
  }
  assert.equal(fileAttempts, 2);
  assert.equal(requests.length, 3);
  for (const { url, body } of requests) {
    assert.equal(url, `${DEEPSEEK_ENDPOINT}/v1/messages`);
    assert.equal(body.model, DEEPSEEK_MODEL);
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.stream, true);
    assert.equal(body.tools[0].name, "offline_tool");
    assert.deepEqual(body.tools[0].input_schema.required, ["ok"]);
    for (const key of ["tool_choice", "parallel_tool_calls", "reasoning_effort"]) assert.equal(Object.hasOwn(body, key), false);
    assert.equal(Object.hasOwn(body.tools[0], "strict"), false);
  }
  assert.deepEqual(requests.map(({ body }) => body.max_tokens), [512, 256, 256]);
  assert.deepEqual(requests[1].body.messages[0].content.find(block => block.type === "image").source,
    { type: "base64", media_type: "image/png", data: data.toString("base64") });
  assert.deepEqual(requests[2].body.messages[0].content.find(block => block.type === "image").source,
    { type: "file", file_id: "file-offline-canary" });
});
