import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { extractLiveMissionReceipt, readLiveMissionReceipt, receiptSessionId } from "../scripts/ai/read_live_mission_receipt.mjs";

const robotId = "g1-unit-01";
const missionRunId = "mission-123";
const source = { kind: "model", provider: "deepseek-official", model: "deepseek-flash" };
const privateText = "PRIVATE_PROMPT_AND_CREDENTIAL_SHOULD_NEVER_APPEAR";
const sessionId = (plugin) => receiptSessionId(robotId, plugin);

function builder(plugin) {
  const session = { header: { id: sessionId(plugin), version: 3 }, events: [] };
  let turn = 0, step = 0;
  function push(type, data) {
    const event = { type, seq: session.events.length, time: 1_000 + session.events.length, data };
    session.events.push(event);
    return event;
  }
  push("request/header", { header: { config: { provider: source.provider, model: source.model,
    apiKey: privateText, headers: { authorization: privateText } }, systemPrompt: privateText }, reason: "initial" });
  function begin(invocation) {
    step = 0;
    push("turn/start", { turn: ++turn });
    push("user/message", invocation === undefined
      ? { source: { kind: "user" }, content: [{ type: "text", text: privateText }] }
      : { source: { kind: "plugin", plugin: "@clawspine/dsh-runtime" }, content: [{ type: "text",
        text: JSON.stringify({ protocol: "clawspine.invocation.v1", invocation }) }] });
  }
  function tool(callId, name, args, content = [{ type: "text", text: "{}" }], meta) {
    const argumentsText = JSON.stringify(args);
    push("step/start", { turn, step: ++step });
    push("assistant/message", { turn, step, message: { source, role: "assistant", content: [
      { type: "tool-call", id: callId, name, arguments: argumentsText },
    ] }, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, secret: privateText },
    stream: [{ type: "chunk", time: 1_001, chunk: { type: "finish", reason: { kind: "tool-calls" } } }] });
    const call = push("tool/call", { turn, step, callId, name, arguments: argumentsText });
    const result = push("tool/result", { turn, step, message: { source: { kind: "tool", callId }, role: "user",
      content: [{ type: "tool-result", toolCallId: callId, content, isError: false }] }, ...(meta ? { meta } : {}) });
    push("step/end", { turn, step });
    return { call, result };
  }
  function terminal(callId, name, terminalResult, correlationId, parameters) {
    return tool(callId, name, parameters, [{ type: "text", text: JSON.stringify(parameters) }], {
      kind: "clawspine.terminal-result.v1", toolName: name, terminalResult, correlationId, parameters,
    });
  }
  return { session, push, begin, tool, terminal };
}

function fixture() {
  const operator = builder("mission-operator"), mission = builder("mission-agent");
  const navigation = builder("hr-navigation"), safety = builder("hr-safeguard");
  const base = { robotId, deadlineMs: 30_000, args: { secret: privateText } };
  operator.begin();
  operator.tool("op-submit", "submit_mission", { objective: privateText }, [{ type: "text", text: JSON.stringify({
    commandId: "mission-command", missionRunId, status: "succeeded", outcome: { missionRunId, state: "completed" },
    mission: { robotId, missionRunId, state: "completed", payload: { objective: privateText } },
  }) }]);
  mission.begin({ ...base, runId: missionRunId, commandId: "mission-command", sourceAgentId: "mission-operator",
    sourceSessionId: sessionId("mission-operator"), toolName: "read_mission_state" });
  mission.tool("mission-safe", "invoke_hr_safeguard", { objective: privateText });
  mission.tool("mission-nav", "invoke_hr_navigation", { objective: privateText });
  mission.terminal("mission-done", "mission_commit", "mission-commit", missionRunId,
    { missionRunId, state: "completed", summary: privateText });
  const navigationRunId = "mission-nav:hr-navigation";
  navigation.begin({ ...base, runId: navigationRunId, commandId: "mission-nav", sourceAgentId: "mission-agent",
    sourceSessionId: sessionId("mission-agent"), toolName: "navigation_goal" });
  const image = { type: "image", attachment: { attachmentId: privateText, name: privateText,
    mediaType: "image/png", width: 128, height: 96, bytes: 1024 } };
  navigation.tool("nav-camera", "read_camera", {}, [image]);
  navigation.tool("nav-depth", "read_depth", {}, [image]);
  navigation.tool("nav-pose", "read_pose", {});
  navigation.tool("nav-walk", "walk", { x: 0.5, y: 0 });
  navigation.tool("nav-turn", "turn", { angle: 30, mode: "relative" });
  navigation.terminal("nav-done", "navigation_complete", "navigation-complete", navigationRunId,
    { runId: navigationRunId, status: "arrived", finalPose: { frame: "world", x: 0.5, y: 0, yaw: Math.PI / 6 }, reason: privateText });
  const approvalRun = "mission-safe:hr-safeguard";
  safety.begin({ ...base, runId: approvalRun, commandId: "mission-safe", sourceAgentId: "mission-agent",
    sourceSessionId: sessionId("mission-agent"), toolName: "safety_review" });
  safety.terminal("safe-approval", "safety_verdict", "safety-verdict", approvalRun,
    { auditId: approvalRun, verdict: "allow", risk: "low", reason: privateText });
  for (const name of ["walk", "turn"]) {
    const call = navigation.session.events.find((event) => event.type === "tool/call" && event.data.name === name);
    const proposed = { ...base, commandId: call.data.callId, runId: call.data.callId,
      sourceAgentId: navigation.session.header.id, sourceSessionId: navigation.session.header.id,
      toolName: name === "walk" ? "walk_to" : "turn_to", args: JSON.parse(call.data.arguments) };
    const auditId = `${proposed.runId}:${proposed.commandId}`;
    safety.begin({ ...base, runId: auditId, commandId: `safety-audit:${auditId}`, sourceAgentId: "core:safety-audit",
      sourceSessionId: "core:safety-audit", toolName: "safety_review", args: { kind: "actuation", proposedInvocation: proposed } });
    safety.terminal(`safe-${name}`, "safety_verdict", "safety-verdict", auditId,
      { auditId, verdict: "allow", risk: "low", reason: privateText });
  }
  return { missionRunId, sessions: { "mission-operator": operator.session, "mission-agent": mission.session,
    "hr-navigation": navigation.session, "hr-safeguard": safety.session } };
}

test("correlates all four native Agents, counts model settlements rather than header snapshots, and redacts payloads", () => {
  const input = fixture();
  const receipt = extractLiveMissionReceipt(input);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.navigationRunId, "mission-nav:hr-navigation");
  assert.equal(receipt.navigation.finalPose.x, 0.5);
  assert.deepEqual(receipt.agents.map(({ modelRequestCount }) => modelRequestCount), [1, 3, 6, 3]);
  assert.equal(receipt.agents[2].usage.totalTokens, 30);
  assert.equal(receipt.agents[2].usageReportedRequests, 6);
  assert.deepEqual(receipt.robotToolCalls.map(({ name }) => name), ["read_camera", "read_depth", "read_pose", "walk", "turn"]);
  assert.equal(receipt.safetyVerdicts.length, 3);
  assert.equal(receipt.imageInputEvidence.length, 2);
  assert.equal(receipt.imageInputEvidence[0].wireDeliveryProven, false);
  assert.equal(JSON.stringify(receipt).includes(privateText), false);
});

test("counts failed native request attempts and numeric usage without copying failure payloads", () => {
  const input = fixture();
  const events = input.sessions["hr-navigation"].events;
  events.splice(4, 0, { type: "assistant/attempt", data: { turn: 1, step: 1,
    stream: [{ type: "chunk", chunk: { type: "usage", usage: { inputTokens: 1, outputTokens: 0 } } },
      { type: "chunk", chunk: { type: "finish", reason: { kind: "error", failure: { message: privateText } } } }] } });
  events.forEach((event, index) => { event.seq = index; });
  const navigation = extractLiveMissionReceipt(input).agents[2];
  assert.equal(navigation.modelRequestCount, 7);
  assert.equal(navigation.failedAttemptCount, 1);
  assert.equal(navigation.usage.inputTokens, 19);
  assert.equal(JSON.stringify(navigation).includes(privateText), false);
});

test("does not count unrelated subsequent turns or their model selections", () => {
  const input = fixture();
  const events = input.sessions["hr-navigation"].events;
  events.push({ seq: events.length, type: "assistant/message", data: { turn: 999, step: 1,
    message: { source: { kind: "model", provider: "unrelated", model: "unrelated" } }, stream: [] } });
  assert.equal(extractLiveMissionReceipt(input).agents[2].modelRequestCount, 6);
});

const corruptions = [
  ["Session version", (v) => { v.sessions["mission-agent"].header.version = 2; }, /Session v3/],
  ["Session identity", (v) => { v.sessions["mission-agent"].header.id = sessionId("hr-navigation"); }, /Session identity/],
  ["spoofed user invocation", (v) => { v.sessions["mission-agent"].events[2].data.source = { kind: "user" }; }, /authentic correlated invocation/],
  ["effective request route", (v) => { v.sessions["hr-navigation"].events[0].data.header.config.provider = "offline"; }, /request provider\/model/],
  ["model response provenance", (v) => { const e = v.sessions["hr-navigation"].events.find((e) => e.type === "assistant/message");
    e.data.message.source = { ...source, model: "fake-model" }; }, /response provenance/],
  ["missing terminal metadata", (v) => { const e = v.sessions["mission-agent"].events.find((e) => e.data?.meta); delete e.data.meta; }, /terminal result not yet/],
  ["terminal mismatch", (v) => { const e = v.sessions["mission-agent"].events.find((e) => e.data?.meta);
    e.data.meta.parameters = { ...e.data.meta.parameters, state: "blocked" }; }, /successful state/],
  ["tool result error", (v) => { const e = v.sessions["hr-navigation"].events.find((e) => e.type === "tool/result");
    e.data.message.content[0].isError = true; }, /tool result failed/],
  ["model/tool args drift", (v) => { const e = v.sessions["hr-navigation"].events.find((e) => e.type === "tool/call" && e.data.name === "walk");
    e.data.arguments = '{"x":5,"y":0}'; }, /arguments mismatch/],
  ["unproved async verdict", (v) => { const e = v.sessions["hr-safeguard"].events.find((e) => e.data?.meta?.parameters?.auditId === "nav-walk:nav-walk");
    delete e.data.meta; }, /terminal result not yet/],
  ["ambiguous Navigation delegation", (v) => { const events = v.sessions["mission-agent"].events;
    const at = events.findIndex((e) => e.type === "tool/call" && e.data.name === "invoke_hr_navigation");
    events.splice(at, 0, structuredClone(events[at])); events.forEach((e, index) => { e.seq = index; }); }, /exactly one Navigation/],
];
for (const [name, mutate, error] of corruptions) test(`fails closed for ${name}`, () => {
  const input = fixture(); mutate(input);
  assert.throws(() => extractLiveMissionReceipt(input), error);
});

const previousHome = "/tmp/clawspine-isaac-alpha-real-20260909-02/dsh-home";
function sessionArtifactDigest(root) {
  const hash = createHash("sha256");
  function visit(path) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.name.includes(".jsonl")) hash.update(child).update(readFileSync(child));
    }
  }
  visit(root);
  return hash.digest("hex");
}
test("public read-only backend extracts prior real native-v3 offline run and cannot mislabel it as DeepSeek", {
  skip: !existsSync(join(previousHome, "sessions")),
}, async () => {
  const before = sessionArtifactDigest(join(previousHome, "sessions"));
  const options = { dshHome: previousHome, missionRunId: "ab1e07d3-b12c-49dc-b9b7-030164e59c1d" };
  await assert.rejects(readLiveMissionReceipt(options), /provider\/model/);
  const receipt = await readLiveMissionReceipt({ ...options,
    expectedProvider: "clawspine-validation-offline", expectedModel: "scripted-g1-v1" });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.agents.map(({ modelRequestCount }) => modelRequestCount), [1, 4, 9, 3]);
  assert.equal(receipt.agents[2].usage, null);
  assert.equal(receipt.imageInputEvidence.length, 4);
  assert.equal(sessionArtifactDigest(join(previousHome, "sessions")), before);
});
