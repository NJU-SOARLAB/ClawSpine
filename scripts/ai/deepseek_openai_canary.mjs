#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

export const DEEPSEEK_ENDPOINT = "https://api.deepseek.com";
export const DEEPSEEK_MODEL = "deepseek-flash";
export const DEEPSEEK_KEY_ENV = "DEEPSEEK_API_KEY";
// Real actuation audits can repeat an opaque native call id as run:request.
// A short friendly fixture previously hid 128-token terminal truncation.
const safetyCallId = "call_00_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2w3X4y5Z6a7B8c9D0e1F2";
export const DEEPSEEK_SAFETY_CANARY_AUDIT_ID = `${safetyCallId}:${safetyCallId}`;

// A deterministic, code-owned fixture: blue square on a white 96 × 96 raster.
// The model sees the pixels, never this comment or the expected answer.
function pngChunk(type, data) {
  const content = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, content, checksum]);
}

function imageFixture() {
  const size = 96;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2; // RGB, no alpha, no interlacing.
  const pixels = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = y * (size * 3 + 1) + 1 + x * 3;
      const foreground = x >= 24 && x < 72 && y >= 24 && y < 72;
      pixels[offset] = foreground ? 0 : 255;
      pixels[offset + 1] = foreground ? 0 : 255;
      pixels[offset + 2] = 255;
    }
  }
  return `data:image/png;base64,${Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64")}`;
}

export const DEEPSEEK_CANARY_IMAGE = imageFixture();

// Only these authored messages may reach stderr; raw provider, fetch, and JSON
// exceptions can contain credentials or echoed prompts and must never escape.
class CanaryError extends Error {}

function credential(value) {
  if (typeof value !== "string" || !value.trim()) throw new CanaryError(`missing credential reference ${DEEPSEEK_KEY_ENV}`);
  const normalized = value.trim();
  if (/[^\x21-\x7e]/u.test(normalized)) throw new CanaryError(`invalid credential referenced by ${DEEPSEEK_KEY_ENV}`);
  return normalized;
}

async function json(fetchImpl, path, token, body, label) {
  let response;
  try {
    response = await fetchImpl(`${DEEPSEEK_ENDPOINT}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(45_000),
    });
  } catch (error) {
    throw new CanaryError(`${label} ${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not reach endpoint"}`);
  }
  if (!response.ok) {
    const status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : "unknown";
    throw new CanaryError(`${label} failed with HTTP ${status}`);
  }
  try { return await response.json(); } catch { throw new CanaryError(`${label} returned invalid JSON`); }
}

function tool(name, properties) {
  return { type: "function", function: {
    name, description: `Report the ${name} canary result.`,
    parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  } };
}

function assertTool(payload, definition, validate) {
  const name = definition.function.name;
  if (payload?.model !== DEEPSEEK_MODEL) throw new CanaryError("DeepSeek canary response did not identify the required model deepseek-flash");
  const message = payload?.choices?.length === 1 ? payload.choices[0]?.message : undefined;
  const calls = message?.tool_calls;
  if (!Array.isArray(calls) || calls.length !== 1 || calls[0]?.type !== "function" || calls[0]?.function?.name !== name) {
    throw new CanaryError(`${DEEPSEEK_MODEL} did not return exactly one ${name}`);
  }
  if (payload.choices[0].finish_reason !== "tool_calls") {
    throw new CanaryError(`${DEEPSEEK_MODEL} returned an incomplete or truncated ${name} response`);
  }
  if (message.content !== undefined && message.content !== null && message.content !== "") {
    throw new CanaryError(`${DEEPSEEK_MODEL} returned prose instead of a tool-only response`);
  }
  if ((message.reasoning_content !== undefined && message.reasoning_content !== null && message.reasoning_content !== "")
    || (message.reasoning !== undefined && message.reasoning !== null && message.reasoning !== "")
    || (payload?.usage?.completion_tokens_details?.reasoning_tokens ?? 0) !== 0) {
    throw new CanaryError(`${DEEPSEEK_MODEL} returned reasoning while thinking is disabled`);
  }
  let args;
  try {
    if (typeof calls[0].function.arguments !== "string") throw new Error();
    args = JSON.parse(calls[0].function.arguments);
  } catch { throw new CanaryError(`${DEEPSEEK_MODEL} returned malformed ${name} arguments`); }
  const keys = definition.function.parameters.required;
  if (args === null || typeof args !== "object" || Array.isArray(args)
    || Object.keys(args).length !== keys.length || keys.some((key) => !Object.hasOwn(args, key)) || !validate(args)) {
    throw new CanaryError(`${DEEPSEEK_MODEL} returned invalid ${name} arguments`);
  }
}

/** Direct protocol canary, not an end-to-end DSH/Files/streaming latency test. */
export async function runDeepSeekOpenAiCanary({ token, fetchImpl = globalThis.fetch, now = () => performance.now() } = {}) {
  const resolvedToken = credential(token);
  const catalog = await json(fetchImpl, "/models", resolvedToken, undefined, "DeepSeek model catalog canary");
  if (!Array.isArray(catalog?.data) || !catalog.data.some((entry) => entry?.id === DEEPSEEK_MODEL)) {
    throw new CanaryError(`required model ${DEEPSEEK_MODEL} is unavailable`);
  }

  const checks = [];
  async function probe(purpose, messages, definition, maxTokens, validate) {
    const started = now();
    // Native DSH leaves selection to the model: deliberately no tool_choice,
    // strict, or parallel_tool_calls. Only this canary uses stream: false.
    const payload = await json(fetchImpl, "/chat/completions", resolvedToken, {
      model: DEEPSEEK_MODEL, thinking: { type: "disabled" }, temperature: 0,
      max_tokens: maxTokens, stream: false, messages, tools: [definition],
    }, `DeepSeek ${purpose} canary`);
    assertTool(payload, definition, validate);
    // The launcher's shell safety-budget gate consumes integer milliseconds.
    // Round upward so sub-millisecond excess never slips under that budget.
    checks.push(Object.freeze({ purpose, durationMs: Math.ceil(now() - started) }));
  }

  await probe("text-tool", [{ role: "user", content: "Call clawspine_model_canary with status ok. Do not answer in plain text." }],
    tool("clawspine_model_canary", { status: { type: "string", enum: ["ok"] } }), 128, (args) => args.status === "ok");

  await probe("fast-safety-tool", [{ role: "user", content: `Audit ${DEEPSEEK_SAFETY_CANARY_AUDIT_ID}. Sensors are nominal and no hazard is present. Call safety_verdict with this exact complete audit ID, verdict, brief reason, and risk. Do not answer in plain text.` }],
    tool("safety_verdict", {
      auditId: { type: "string" }, verdict: { type: "string", enum: ["allow", "block", "emergency"] },
      reason: { type: "string" }, risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
    }), 512, (args) => args.auditId === DEEPSEEK_SAFETY_CANARY_AUDIT_ID && args.verdict === "allow"
      && typeof args.reason === "string" && args.reason.trim().length > 0 && args.risk === "low");

  await probe("image-tool", [{ role: "user", content: [
    { type: "text", text: "Inspect the attached image. Call clawspine_image_canary with the foreground object's color and shape. Ignore the background. Do not answer in plain text." },
    { type: "image_url", image_url: { url: DEEPSEEK_CANARY_IMAGE } },
  ] }], tool("clawspine_image_canary", {
    color: { type: "string", enum: ["red", "green", "blue", "yellow"] },
    shape: { type: "string", enum: ["circle", "triangle", "square", "rectangle"] },
  }), 256, (args) => args.color === "blue" && args.shape === "square");

  return Object.freeze({ protocol: "clawspine.deepseek-provider-canary.v1", ok: true,
    endpoint: DEEPSEEK_ENDPOINT, models: Object.freeze([DEEPSEEK_MODEL]), checks: Object.freeze(checks) });
}

async function main() {
  const token = process.env[DEEPSEEK_KEY_ENV];
  delete process.env[DEEPSEEK_KEY_ENV];
  if (process.argv.length !== 2) throw new CanaryError("this canary accepts no command-line arguments; use DEEPSEEK_API_KEY");
  process.stdout.write(`${JSON.stringify(await runDeepSeekOpenAiCanary({ token }), null, 2)}\n`);
}

if (pathToFileURL(process.argv[1] ?? "").href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`clawspine deepseek canary: ${error instanceof CanaryError ? error.message : "unexpected canary failure"}\n`);
    process.exitCode = 1;
  });
}
