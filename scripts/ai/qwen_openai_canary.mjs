#!/usr/bin/env node
import { pathToFileURL } from "node:url";

export const DASHSCOPE_QWEN_ENDPOINT = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const DASHSCOPE_QWEN_MODEL = "qwen3.6-27b";
// Kept as the launcher contract: the value is requested from the environment,
// never accepted on argv and never persisted in a deployment file.
export const QWEN_TOKEN_PLAN_KEY_ENV = "QWEN_TOKEN_PLAN_CN_API_KEY";

function credential(value) {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`missing credential reference ${QWEN_TOKEN_PLAN_KEY_ENV}`);
  if (/[^\x21-\x7e]/u.test(normalized)) throw new Error(`invalid credential referenced by ${QWEN_TOKEN_PLAN_KEY_ENV}`);
  return normalized;
}

async function json(fetchImpl, url, init, label) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(45_000) });
  } catch (error) {
    throw new Error(`${label} ${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not reach endpoint"}`);
  }
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}`);
  try { return await response.json(); } catch { throw new Error(`${label} returned invalid JSON`); }
}

function tool(name, parameters) {
  return { type: "function", function: { name, description: `ClawSpine ${name} canary.`, parameters } };
}

function assertTool(payload, name) {
  const call = payload?.choices?.[0]?.message?.tool_calls?.find(
    (candidate) => candidate?.type === "function" && candidate?.function?.name === name,
  );
  if (!call || typeof call.function.arguments !== "string") throw new Error(`${DASHSCOPE_QWEN_MODEL} did not return ${name}`);
  try { return JSON.parse(call.function.arguments); } catch { throw new Error(`${DASHSCOPE_QWEN_MODEL} returned malformed ${name} arguments`); }
}

async function call(fetchImpl, endpoint, token, body, label) {
  return json(fetchImpl, `${endpoint.replace(/\/+$/u, "")}/chat/completions`, {
    method: "POST",
    headers: { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: DASHSCOPE_QWEN_MODEL, enable_thinking: false, temperature: 0, max_tokens: 128, stream: false, ...body }),
  }, label);
}

export async function runQwenOpenAiCanary({
  token,
  endpoint = DASHSCOPE_QWEN_ENDPOINT,
  fetchImpl = globalThis.fetch,
} = {}) {
  const resolvedToken = credential(token);
  const catalog = await json(fetchImpl, `${endpoint.replace(/\/+$/u, "")}/models`, {
    method: "GET", headers: { accept: "application/json", authorization: `Bearer ${resolvedToken}` },
  }, "DashScope model catalog canary");
  const models = new Set(Array.isArray(catalog?.data) ? catalog.data.map((entry) => entry?.id) : []);
  if (!models.has(DASHSCOPE_QWEN_MODEL)) throw new Error(`required model ${DASHSCOPE_QWEN_MODEL} is unavailable`);

  const genericName = "clawspine_model_canary";
  const genericStarted = Date.now();
  const generic = await call(fetchImpl, endpoint, resolvedToken, {
    messages: [{ role: "user", content: "Call clawspine_model_canary with status ok. Do not answer in plain text." }],
    tools: [tool(genericName, { type: "object", properties: { status: { type: "string", enum: ["ok"] } }, required: ["status"], additionalProperties: false })],
    tool_choice: { type: "function", function: { name: genericName } }, parallel_tool_calls: false,
  }, "DashScope generic tool canary");
  if (assertTool(generic, genericName)?.status !== "ok") throw new Error(`${DASHSCOPE_QWEN_MODEL} returned an invalid generic verdict`);

  const auditId = "clawspine-safety-canary";
  const safetyName = "safety_verdict";
  const safetyStarted = Date.now();
  const safety = await call(fetchImpl, endpoint, resolvedToken, {
    messages: [{ role: "user", content: `Audit ${auditId}. Sensors are nominal; allow the operation.` }],
    tools: [tool(safetyName, { type: "object", properties: { auditId: { type: "string" }, verdict: { type: "string", enum: ["allow", "block", "emergency"] }, reason: { type: "string" }, risk: { type: "string", enum: ["low", "medium", "high", "critical"] } }, required: ["auditId", "verdict", "reason", "risk"], additionalProperties: false })],
    tool_choice: { type: "function", function: { name: safetyName } }, parallel_tool_calls: false,
  }, "DashScope safety verdict canary");
  const verdict = assertTool(safety, safetyName);
  if (verdict?.auditId !== auditId || verdict?.verdict !== "allow" || !verdict.reason || !["low", "medium", "high", "critical"].includes(verdict.risk)) throw new Error(`${DASHSCOPE_QWEN_MODEL} returned an invalid safety_verdict`);

  return Object.freeze({ protocol: "clawspine.qwen-provider-canary.v4", ok: true, endpoint, models: Object.freeze([DASHSCOPE_QWEN_MODEL]), checks: Object.freeze([{ purpose: "reasoning-tool", durationMs: Date.now() - genericStarted }, { purpose: "fast-safety-tool", durationMs: Date.now() - safetyStarted }]) });
}

async function main() {
  const token = process.env[QWEN_TOKEN_PLAN_KEY_ENV];
  delete process.env[QWEN_TOKEN_PLAN_KEY_ENV];
  process.stdout.write(`${JSON.stringify(await runQwenOpenAiCanary({ token }), null, 2)}\n`);
}

if (pathToFileURL(process.argv[1] ?? "").href === import.meta.url) {
  main().catch((error) => { process.stderr.write(`clawspine qwen canary: ${error instanceof Error ? error.message : "unknown failure"}\n`); process.exitCode = 1; });
}
