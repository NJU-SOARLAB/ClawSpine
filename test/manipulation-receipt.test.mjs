import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractManipulationReceipt, readManipulationReceipt } from "../scripts/arena/read-manipulation-receipt.mjs";
import { receiptSessionId } from "../scripts/ai/read_live_mission_receipt.mjs";
import { materializeNativeSubmissionArguments, missionSubmissionValidationReason }
  from "../packages/mission-operator/dist/submission-validation.js";

const robotId = "g1-arena", missionRunId = "mission-123", hrRunId = "mission-manip:hr-manipulation";
const instruction = "请把桌子上的棕色盒子搬到蓝色筐里，放稳后松手停下。";
const secret = "PRIVATE_HEADER_AND_SYSTEM_PROMPT_MUST_NOT_LEAK";
const source = { kind: "model", provider: "deepseek-official", model: "deepseek-flash" };
const goal = { taskId: "task-01", objectId: "brown_box", sourceId: "source_table", destinationId: "blue_sorting_bin" };
const policy = { provider: "nvidia", model: "GN1x-Tuned-Arena-G1-Loco-Manipulation", checkpointSha256: "a".repeat(64),
  controller: "homie_v2", embodiment: "g1-dex3-43dof", executionMode: "live" };
const sid = (plugin) => receiptSessionId(robotId, plugin);
function builder(plugin) {
  const session = { header: { id: sid(plugin), version: 3 }, events: [] };
  let turn = 0, step = 0;
  const push = (type, data) => {
    const event = { seq: session.events.length, time: 1000 + session.events.length, type, data };
    session.events.push(event); return event;
  };
  push("request/header", { header: { config: { provider: source.provider, model: source.model,
    apiKey: secret, headers: { authorization: secret } }, systemPrompt: secret } });
  function begin(invocation) {
    push("turn/start", { turn: ++turn }); step = 0;
    push("user/message", invocation === undefined
      ? { source: { kind: "user" }, id: "user-task-01", content: [{ type: "text", text: instruction }] }
      : { source: { kind: "plugin", plugin: "@clawspine/dsh-runtime" }, content: [{ type: "text",
        text: JSON.stringify({ protocol: "clawspine.invocation.v1", invocation }) }] });
  }
  function tool(callId, name, args, canonical = {}, extra = [], meta) {
    const argumentsText = JSON.stringify(args);
    push("step/start", { turn, step: ++step });
    push("assistant/message", { turn, step, message: { source: { ...source }, role: "assistant", content: [
      { type: "tool-call", id: callId, name, arguments: argumentsText },
    ] }, stream: [{ type: "chunk", chunk: { type: "finish", reason: { kind: "tool-calls" } } }],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, secret } });
    push("tool/call", { turn, step, callId, name, arguments: argumentsText });
    push("tool/result", { turn, step, message: { source: { kind: "tool", callId }, role: "user", content: [
      { type: "tool-result", toolCallId: callId, isError: false,
        content: [{ type: "text", text: JSON.stringify(canonical) }, ...structuredClone(extra)] },
    ] }, ...(meta === undefined ? {} : { meta: structuredClone(meta) }) });
    push("step/end", { turn, step });
  }
  function terminal(callId, name, result, correlationId, parameters) {
    tool(callId, name, parameters, parameters, [], { kind: "clawspine.terminal-result.v1", toolName: name,
      terminalResult: result, correlationId, parameters });
  }
  return { session, begin, push, tool, terminal };
}
function fixture() {
  const op = builder("mission-operator"), mission = builder("mission-agent"), hr = builder("hr-manipulation"), safe = builder("hr-safeguard");
  const receipt = { protocol: "clawspine.manipulation-execution-receipt.v1", runId: hrRunId, robotId,
    status: "completed", objectId: goal.objectId, sourceId: goal.sourceId, destinationId: goal.destinationId,
    sourceSessionId: sid("hr-manipulation"), completedAtMs: 1016, episodeId: "episode-01", physicalInvocationId: "physical-call",
    state: { objectPose: { frame: "world", position: { x: 1, y: 0, z: 0.1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      grasp: "released", placement: "at_destination", robotMotion: "stopped" }, policy,
    evidenceRef: "arena:episode-01:physical-witness", verification: { graspObserved: true, placementObserved: true,
      releaseObserved: true, robotStopped: true, resourcesReleased: true } };
  const { protocol, sourceSessionId, completedAtMs, verification, ...fields } = receipt;
  const completed = { ...fields, reason: "Host-verified measured grasp/place/release/stop" };
  const missionCompleted = { missionRunId, state: "completed", summary: "The object is placed; robot stopped." };
  const allow = { auditId: "mission-safe:hr-safeguard", verdict: "allow", risk: "low", reason: "Measured scene supports this bounded simulated objective" };
  const scene = { description: { robotId, goals: [goal], policy }, snapshot: { robotId, sequence: 3, capturedAtMs: 999, simTimeS: 0.06 } };
  const base = { robotId, deadlineMs: 30000 };
  op.begin();
  op.tool("operator-submit", "submit_mission", { objective: instruction }, { commandId: "mission-command", missionRunId,
    status: "succeeded", replayed: false, outcome: missionCompleted,
    mission: { robotId, missionRunId, state: "completed", payload: { objective: instruction } } });
  mission.begin({ ...base, runId: missionRunId, commandId: "mission-command", toolName: "read_mission_state",
    sourceAgentId: "mission-operator", sourceSessionId: sid("mission-operator"), args: { objective: instruction } });
  mission.tool("mission-scene", "read_manipulation_state", {}, scene);
  mission.tool("mission-safe", "invoke_hr_safeguard", { goal }, allow);
  mission.tool("mission-manip", "invoke_hr_manipulation", { goal }, completed);
  mission.terminal("mission-complete", "mission_commit", "mission-commit", missionRunId, missionCompleted);
  hr.begin({ ...base, runId: hrRunId, commandId: "mission-manip", toolName: "manipulation_goal",
    sourceAgentId: "mission-agent", sourceSessionId: sid("mission-agent"), args: { goal } });
  hr.tool("hr-scene", "read_manipulation_state", {}, scene);
  hr.tool("hr-camera", "read_camera", {}, { kind: "rgb", capturedAtMs: 999, sequence: 3, width: 640, height: 480 }, [{ type: "image", attachment: {
    attachmentId: secret, name: secret, mediaType: "image/png", width: 640, height: 480, bytes: 2048 } }]);
  hr.tool("physical-call", "execute_manipulation", { goal }, receipt);
  hr.terminal("hr-complete", "manipulation_complete", "manipulation-complete", hrRunId, completed);
  safe.begin({ ...base, runId: allow.auditId, commandId: "mission-safe", toolName: "safety_review",
    sourceAgentId: "mission-agent", sourceSessionId: sid("mission-agent"), args: { goal } });
  safe.terminal("safe-allow", "safety_verdict", "safety-verdict", allow.auditId, allow);
  const auditId = `${hrRunId}:physical-call`;
  safe.begin({ ...base, runId: auditId, commandId: `safety-audit:${auditId}`, toolName: "safety_review",
    sourceAgentId: "core:safety-audit", sourceSessionId: "core:safety-audit", args: { kind: "actuation", proposedInvocation: {
      ...base, runId: hrRunId, commandId: "physical-call", sourceAgentId: "hr-manipulation", sourceSessionId: sid("hr-manipulation"),
      toolName: "execute_manipulation", args: { goal },
    }, tool: { name: "execute_manipulation", classification: "actuate", exclusiveResources: ["chassis", "arms", "hands"] } } });
  safe.terminal("async-allow", "safety_verdict", "safety-verdict", auditId, { ...allow, auditId });
  return { robotId, missionRunId, expectedUserText: instruction, expectedGoal: structuredClone(goal), expectedEpisodeId: "episode-01",
    sessions: { "mission-operator": op.session, "mission-agent": mission.session, "hr-manipulation": hr.session, "hr-safeguard": safe.session } };
}
const events = (input, plugin) => input.sessions[plugin].events;
const call = (input, plugin, name) => events(input, plugin).find((event) => event.type === "tool/call" && event.data.name === name);
const result = (input, plugin, name) => events(input, plugin).find((event) => event.type === "tool/result"
  && event.data.message.source.callId === call(input, plugin, name).data.callId);
function editCanonical(input, plugin, name, edit) {
  const block = result(input, plugin, name).data.message.content[0].content[0];
  const value = JSON.parse(block.text); edit(value); block.text = JSON.stringify(value);
}
function editInvocation(input, plugin, runId, edit) {
  for (const event of events(input, plugin)) {
    if (event.type !== "user/message" || event.data.source.kind !== "plugin") continue;
    const block = event.data.content[0], value = JSON.parse(block.text);
    if (value.invocation.runId === runId) { edit(value.invocation); block.text = JSON.stringify(value); return; }
  }
  throw new Error("Missing test invocation");
}
function renameTool(input, plugin, name, replacement) {
  const nativeCall = call(input, plugin, name);
  nativeCall.data.name = replacement;
  for (const event of events(input, plugin)) for (const block of event.data?.message?.content ?? []) {
    if (block.type === "tool-call" && block.id === nativeCall.data.callId) block.name = replacement;
  }
}
function insertRejectedProxy(input, options = {}) {
  const timeline = events(input, "mission-agent");
  const at = timeline.indexOf(call(input, "mission-agent", "invoke_hr_manipulation"));
  const copied = structuredClone(timeline.slice(at - 2, at + 3));
  const callId = options.callId ?? "schema-rejected-proxy";
  const argumentsText = JSON.stringify(options.args ?? { request: `Transfer using ${JSON.stringify(goal)}` });
  for (const event of copied) {
    event.data.step = 90;
    if (event.type === "assistant/message") {
      event.data.message.content[0].id = callId;
      event.data.message.content[0].arguments = argumentsText;
    }
    if (event.type === "tool/call") { event.data.callId = callId; event.data.arguments = argumentsText; }
    if (event.type === "tool/result") {
      event.data.message.source.callId = callId;
      const block = event.data.message.content[0];
      block.toolCallId = callId; block.isError = options.isError ?? true;
      block.content = [{ type: "text", text: options.message ?? "Error: MANIPULATION_STRUCTURED_GOAL_REQUIRED: pass exact top-level goal; text is not a typed goal" }];
      if (options.nativeError) event.data.error = options.nativeError;
    }
  }
  timeline.splice(options.after ? at + 3 : at - 2, 0, ...copied);
  timeline.forEach((event, index) => { event.seq = index; });
  return copied;
}

function insertRejectedOperator(input, options = {}) {
  const timeline = events(input, "mission-operator");
  const at = timeline.indexOf(call(input, "mission-operator", "submit_mission"));
  const copied = structuredClone(timeline.slice(at - 2, at + 3));
  const callId = options.callId ?? "schema-rejected-operator";
  const raw = options.raw ?? '{"objective":';
  const reason = missionSubmissionValidationReason(materializeNativeSubmissionArguments(raw));
  for (const event of copied) {
    event.data.step = 99;
    if (event.type === "assistant/message") {
      event.data.message.content[0].id = callId;
      event.data.message.content[0].arguments = raw;
    }
    if (event.type === "tool/call") { event.data.callId = callId; event.data.arguments = raw; }
    if (event.type === "tool/result") {
      event.data.message.source.callId = callId;
      const block = event.data.message.content[0];
      block.toolCallId = callId; block.isError = true;
      block.content = [{ type: "text", text: `Error: ${reason}` }];
    }
  }
  timeline.splice(options.after ? at + 3 : at - 2, 0, ...copied);
  timeline.forEach((event, index) => { event.seq = index; });
  return copied;
}

/** Synthetic native fixture of the exact malformed bytes/host error observed
 * in batch05 task01. No source journal, failed score or earlier audit is edited.
 */
function insertRejectedSafety(input, options = {}) {
  const timeline = events(input, "mission-agent");
  const at = timeline.indexOf(call(input, "mission-agent", "invoke_hr_safeguard"));
  const copied = structuredClone(timeline.slice(at - 2, at + 3));
  const callId = "malformed-safety-before-dispatch";
  const raw = options.raw ?? '{"goal":: ';
  for (const event of copied) {
    event.data.step = 91;
    if (event.type === "assistant/message") {
      event.data.message.content[0].id = callId;
      event.data.message.content[0].arguments = raw;
    }
    if (event.type === "tool/call") { event.data.callId = callId; event.data.arguments = raw; }
    if (event.type === "tool/result") {
      event.data.message.source.callId = callId;
      const block = event.data.message.content[0];
      block.toolCallId = callId; block.isError = true;
      block.content = [{ type: "text", text: "Error: tool arguments must be a JSON object" }];
    }
  }
  timeline.splice(options.after ? at + 3 : at - 2, 0, ...copied);
  timeline.forEach((event, index) => { event.seq = index; event.time = 1000 + index; });
  return copied;
}

test("records the exact observed case01 malformed Safeguard correction without losing real approval or native request counts", () => {
  const value = fixture(); const copied = insertRejectedSafety(value);
  const receipt = extractManipulationReceipt(value);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.rejectedSafetyCalls.length, 1);
  const rejection = receipt.rejectedSafetyCalls[0];
  assert.equal(rejection.hostError, "Error: tool arguments must be a JSON object");
  assert.equal(rejection.argumentSha256, createHash("sha256").update('{"goal":: ').digest("hex"));
  assert.equal(rejection.noMatchingHrInvocation, true);
  assert.equal(rejection.countedAsSafetyReviewRetry, false);
  assert.equal(rejection.countedAsPhysicalRetry, false);
  assert.equal(rejection.callSeq, copied[2].seq);
  assert.deepEqual(receipt.agents.map(agent => agent.modelRequestCount), [1, 5, 4, 2]);
  assert.deepEqual(receipt.safetyVerdicts.map(verdict => [verdict.kind, verdict.verdict]),
    [["mission-approval", "allow"], ["asynchronous-intent-review", "allow"]]);
  assert.equal(receipt.coreIdentity.resourcesReleased, true);
});

for (const [label, mutate] of [
  ["different host error", copied => { copied[3].data.message.content[0].content[0].text = "Error: SAFETY_DENIED"; }],
  ["appended or forged host error", copied => { copied[3].data.message.content[0].content[0].text += ": fake approval"; }],
  ["generic native error code", copied => { copied[3].data.error = { name: "ToolArgsError", code: "INVALID_ARGS" }; }],
  ["host metadata side effect", copied => { copied[3].data.meta = { kind: "unexpected" }; }],
  ["non-tool result source", copied => { copied[3].data.message.source.kind = "model"; }],
  ["wrong result call identity", copied => { copied[3].data.message.source.callId = "wrong-call"; }],
  ["successful result", copied => { copied[3].data.message.content[0].isError = false; }],
  ["wrong result step", copied => { copied[3].data.step = 999; }],
  ["raw model argument substitution", copied => { copied[1].data.message.content[0].arguments = '{"goal"::  '; }],
  ["fake model source", copied => { copied[1].data.message.source.kind = "plugin"; }],
  ["fake provider", copied => { copied[1].data.message.source.provider = "offline-test"; }],
  ["missing actual native stream", copied => { delete copied[1].data.stream; }],
]) test(`malformed Safeguard correction fails closed for ${label}`, () => {
  const value = fixture(); const copied = insertRejectedSafety(value); mutate(copied);
  assert.throws(() => extractManipulationReceipt(value));
});

for (const raw of ['', '{}', 'null', '[]', '"malformed as a typed object but valid JSON"']) {
  test(`cannot use a Safeguard malformed-JSON error to hide valid JSON/empty native args: ${raw}`, () => {
    const value = fixture(); insertRejectedSafety(value, { raw });
    assert.throws(() => extractManipulationReceipt(value), /only malformed raw JSON/);
  });
}

test("never treats a Safeguard shape rejection after an actual approval as an earlier correction", () => {
  const value = fixture(); insertRejectedSafety(value, { after: true });
  assert.throws(() => extractManipulationReceipt(value), /before the first actual Safeguard approval/);
});

for (const correlated of [false, true]) test(`cannot hide an actual downstream Safeguard invocation (correlated=${correlated})`, () => {
  const value = fixture(); const copied = insertRejectedSafety(value);
  const timeline = events(value, "hr-safeguard");
  const injected = structuredClone(timeline.find(event => event.type === "user/message"));
  const envelope = JSON.parse(injected.data.content[0].text);
  envelope.invocation.runId = correlated ? `${copied[2].data.callId}:hr-safeguard` : "hidden-actual-safety";
  envelope.invocation.commandId = correlated ? copied[2].data.callId : "hidden-safety-command";
  injected.data.content[0].text = JSON.stringify(envelope);
  injected.time = copied[2].time + 1;
  timeline.push(injected); timeline.forEach((event, index) => { event.seq = index; });
  assert.throws(() => extractManipulationReceipt(value), correlated ? /arguments are not a JSON object/ : /hidden actual Safeguard invocation/);
});

test("a corrected malformed shape never erases a real subsequent Safeguard deny", () => {
  const value = fixture(); insertRejectedSafety(value);
  const terminal = result(value, "hr-safeguard", "safety_verdict");
  terminal.data.meta.parameters.verdict = "deny";
  editCanonical(value, "hr-safeguard", "safety_verdict", parameters => { parameters.verdict = "deny"; });
  const proxyResult = events(value, "mission-agent").find(event => event.type === "tool/result"
    && event.data?.message?.source?.callId === "mission-safe");
  const proxyText = proxyResult.data.message.content[0].content[0];
  const proxyValue = JSON.parse(proxyText.text); proxyValue.verdict = "deny"; proxyText.text = JSON.stringify(proxyValue);
  const nativeCall = call(value, "hr-safeguard", "safety_verdict");
  const parameters = JSON.parse(nativeCall.data.arguments); parameters.verdict = "deny";
  nativeCall.data.arguments = JSON.stringify(parameters);
  for (const event of events(value, "hr-safeguard")) for (const block of event.data?.message?.content ?? []) {
    if (block.type === "tool-call" && block.id === nativeCall.data.callId) block.arguments = nativeCall.data.arguments;
  }
  assert.throws(() => extractManipulationReceipt(value), /terminal outcome is not the required successful state/);
});

test("a malformed correction cannot replace the required independent asynchronous Core approval", () => {
  const value = fixture(); insertRejectedSafety(value);
  const asyncTerminal = events(value, "hr-safeguard").find(event => event.data?.meta?.correlationId === `${hrRunId}:physical-call`);
  asyncTerminal.data.meta.parameters.verdict = "deny";
  assert.throws(() => extractManipulationReceipt(value), /terminal outcome is not the required successful state/);
});

test("an admitted failed Safeguard review is not an ignorable schema rejection", () => {
  const value = fixture(); insertRejectedSafety(value);
  const admitted = events(value, "mission-agent").find(event => event.type === "tool/result"
    && event.data?.message?.source?.callId === "mission-safe");
  admitted.data.message.content[0].isError = true;
  admitted.data.message.content[0].content = [{ type: "text", text: "Error: tool arguments must be a JSON object" }];
  assert.throws(() => extractManipulationReceipt(value), /tool result failed/);
});

test("missing Safeguard invocation timestamps cannot conceal a side effect during correction", () => {
  const value = fixture(); insertRejectedSafety(value);
  const invoked = events(value, "hr-safeguard").find(event => event.type === "user/message");
  delete invoked.time;
  assert.throws(() => extractManipulationReceipt(value), /hidden actual Safeguard invocation/);
});

test("accepts malformed raw JSON corrected after exact host guard proof, retaining both native model calls", () => {
  const value = fixture(); insertRejectedOperator(value);
  const receipt = extractManipulationReceipt(value);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.rejectedOperatorCalls.length, 1);
  assert.equal(receipt.rejectedOperatorCalls[0].validationCode, "MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA");
  assert.equal(receipt.rejectedOperatorCalls[0].countedAsMissionRetry, false);
  assert.equal(receipt.agents[0].modelRequestCount, 2);
  assert.equal(receipt.operator.callId, "operator-submit");
});

for (const raw of ['', 'null', '[]', '{}', JSON.stringify({ objective: instruction, context: "wrong type" }),
  JSON.stringify({ objective: instruction, runId: "forged" })]) {
  test(`accepts only an actual host pre-admission shape rejection for ${raw}`, () => {
    const value = fixture(); insertRejectedOperator(value, { raw });
    assert.equal(extractManipulationReceipt(value).rejectedOperatorCalls.length, 1);
  });
}

for (const [label, mutate] of [
  ["valid raw arguments with forged schema error", (copied) => {
    for (const event of copied) {
      if (event.type === "tool/call") event.data.arguments = JSON.stringify({ objective: instruction });
      if (event.type === "assistant/message") event.data.message.content[0].arguments = JSON.stringify({ objective: instruction });
    }
  }],
  ["wrong violation subcode", (copied) => { copied[3].data.message.content[0].content[0].text = "Error: MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA: OBJECTIVE_REQUIRED: objective must be a non-empty string"; }],
  ["generic native schema failure", (copied) => { copied[3].data.error = { name: "ToolArgsError", code: "INVALID_ARGS" }; }],
  ["domain error", (copied) => { copied[3].data.message.content[0].content[0].text = "Error: EXECUTION_FAILED"; }],
  ["assistant-injected error", (copied) => { copied[3].data.message.source.kind = "model"; }],
  ["model provenance drift", (copied) => { copied[1].data.message.source.provider = "offline-test"; }],
  ["model raw arguments mismatch", (copied) => { copied[1].data.message.content[0].arguments = '{"objective": '; }],
  ["success-looking error result", (copied) => { copied[3].data.message.content[0].isError = false; }],
  ["terminal side effect", (copied) => { copied[3].data.meta = { kind: "unexpected" }; }],
  ["missing durable provider stream", (copied) => { delete copied[1].data.stream; }],
]) test(`never disguises ${label} as an Operator schema correction`, () => {
  const value = fixture(); const copied = insertRejectedOperator(value); mutate(copied);
  assert.throws(() => extractManipulationReceipt(value), /only proven host pre-dispatch/);
});

test("rejects even a genuine schema error after the valid Mission attempt", () => {
  const value = fixture(); insertRejectedOperator(value, { after: true });
  assert.throws(() => extractManipulationReceipt(value), /only proven host pre-dispatch/);
});

test("rejects a hidden actual Mission invocation during a claimed schema correction", () => {
  const value = fixture(); insertRejectedOperator(value);
  const timeline = events(value, "mission-agent");
  const injected = structuredClone(timeline.find(event => event.type === "user/message"));
  const invocation = JSON.parse(injected.data.content[0].text);
  invocation.invocation.runId = "hidden-actual-mission";
  invocation.invocation.commandId = "hidden-command";
  injected.data.content[0].text = JSON.stringify(invocation);
  injected.time = 1005;
  timeline.push(injected); timeline.forEach((event, index) => { event.seq = index; });
  assert.throws(() => extractManipulationReceipt(value), /another actual Mission invocation/);
});

test("correlates real native user/model/tool provenance, exact goal, host physical/Core receipt and terminal chain", () => {
  const receipt = extractManipulationReceipt(fixture());
  assert.equal(receipt.ok, true);
  assert.equal(receipt.user.text, instruction);
  assert.deepEqual(receipt.goal, goal);
  assert.equal(receipt.coreIdentity.runId, hrRunId);
  assert.equal(receipt.coreIdentity.commandId, "physical-call");
  assert.deepEqual(receipt.agents.map((agent) => agent.modelRequestCount), [1, 4, 4, 2]);
  assert.equal(receipt.physical.verification.resourcesReleased, true);
  assert.equal(receipt.perceptionCalls.length, 3);
  assert.equal(receipt.safetyVerdicts.length, 2);
  assert.equal(receipt.agents[2].usage.totalTokens, 60);
  assert.equal(receipt.agents[2].independentProviderDeliveryProven, false);
  assert.equal(receipt.user.ingress, "not-recorded");
  assert.equal(receipt.user.browserInteractionProven, false);
  assert.equal(JSON.stringify(receipt).includes(secret), false);
});

const corruptions = [
  ["native Session version", (v) => { v.sessions["hr-manipulation"].header.version = 2; }, /Session v3/],
  ["native Session identity", (v) => { v.sessions["hr-manipulation"].header.id = sid("mission-agent"); }, /identity mismatch/],
  ["unordered events", (v) => { events(v, "mission-agent")[3].seq = 1; }, /sequence/],
  ["plugin-authored user input", (v) => { events(v, "mission-operator")[2].data.source = { kind: "plugin", plugin: "script" }; }, /authentic user instruction/],
  ["different natural-language task", (v) => { v.expectedUserText = "Bring another object"; }, /predeclared task/],
  ["different predeclared goal", (v) => { v.expectedGoal.destinationId = "another_bin"; }, /delegated goal/],
  ["different episode", (v) => { v.expectedEpisodeId = "episode-02"; }, /episode differs/],
  ["scripted provider override", (v) => { v.expectedProvider = "offline"; }, /official DeepSeek provider/],
  ["effective request route", (v) => { events(v, "hr-manipulation")[0].data.header.config.provider = "offline"; }, /request provider\/model/],
  ["scripted assistant source", (v) => { events(v, "hr-manipulation").find((event) => event.type === "assistant/message").data.message.source.kind = "plugin"; }, /response provenance/],
  ["empty provider stream", (v) => { events(v, "hr-manipulation").find((event) => event.type === "assistant/message").data.stream = []; }, /empty native provider stream/],
  ["model tool-argument drift", (v) => { call(v, "hr-manipulation", "execute_manipulation").data.arguments = JSON.stringify({ goal: { ...goal, objectId: "fake" } }); }, /arguments mismatch/],
  ["replayed Mission", (v) => editCanonical(v, "mission-operator", "submit_mission", (value) => { value.replayed = true; }), /fresh completed Mission/],
  ["Mission objective drift", (v) => editCanonical(v, "mission-operator", "submit_mission", (value) => { value.mission.payload.objective = "Something else"; }), /payload mismatch/],
  ["missing actual execution", (v) => renameTool(v, "hr-manipulation", "execute_manipulation", "predict_manipulation"), /exactly one physical execution/],
  ["failed execution transport", (v) => { result(v, "hr-manipulation", "execute_manipulation").data.message.content[0].isError = true; }, /tool result failed/],
  ["unreleased Core resources", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.verification.resourcesReleased = false; }), /canonical physical\/Core receipt/],
  ["missing actual grasp", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.verification.graspObserved = false; }), /canonical physical\/Core receipt/],
  ["future receipt completion time", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.completedAtMs = 999999; }), /completion time lies outside/],
  ["physical command substitution", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.physicalInvocationId = "foreign"; }), /canonical physical\/Core receipt/],
  ["wrong HR run identity", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.runId = "foreign"; }), /canonical physical\/Core receipt/],
  ["receipt differs from terminal", (v) => editCanonical(v, "hr-manipulation", "execute_manipulation", (value) => { value.state.grasp = "holding"; }), /terminal state differs/],
  ["no native terminal metadata", (v) => { delete result(v, "hr-manipulation", "manipulation_complete").data.meta; }, /terminal result/],
  ["missing Mission scene perception", (v) => renameTool(v, "mission-agent", "read_manipulation_state", "read_mission_state"), /measured scene read/],
  ["missing HR scene perception", (v) => renameTool(v, "hr-manipulation", "read_manipulation_state", "read_pose"), /measured scene read/],
  ["goal absent in measured catalog", (v) => editCanonical(v, "hr-manipulation", "read_manipulation_state", (value) => { value.description.goals = []; }), /current scene catalog/],
  ["missing measured snapshot time", (v) => editCanonical(v, "hr-manipulation", "read_manipulation_state", (value) => { delete value.snapshot.capturedAtMs; }), /snapshot provenance/],
  ["camera text without image", (v) => { result(v, "hr-manipulation", "read_camera").data.message.content[0].content.length = 1; }, /native image attachment/],
  ["camera without measured metadata", (v) => editCanonical(v, "hr-manipulation", "read_camera", (value) => { delete value.sequence; }), /camera frame measurement/],
  ["missing camera perception", (v) => renameTool(v, "hr-manipulation", "read_camera", "read_pose"), /actual camera perception/],
  ["Mission proxy contradicts HR result", (v) => editCanonical(v, "mission-agent", "invoke_hr_manipulation", (value) => { value.status = "failed"; }), /canonical HR terminal/],
  ["missing explicit safety approval", (v) => renameTool(v, "mission-agent", "invoke_hr_safeguard", "read_health_metrics"), /explicit Safeguard/],
  ["missing asynchronous safety terminal", (v) => { const event = events(v, "hr-safeguard").find((event) => event.data?.meta?.correlationId === `${hrRunId}:physical-call`); delete event.data.meta; }, /terminal result/],
  ["wrong asynchronous intent", (v) => editInvocation(v, "hr-safeguard", `${hrRunId}:physical-call`, (value) => { value.args.proposedInvocation.args.goal.objectId = "other"; }), /physical-intent\/Core identity/],
  ["incomplete Core resource ownership", (v) => editInvocation(v, "hr-safeguard", `${hrRunId}:physical-call`, (value) => { value.args.tool.exclusiveResources = ["chassis"]; }), /physical-intent\/Core identity/],
  ["wrong trusted HR invocation goal", (v) => editInvocation(v, "hr-manipulation", hrRunId, (value) => { value.args.goal.destinationId = "other"; }), /delegation identity\/goal/],
];
for (const [name, mutate, expectedError] of corruptions) test(`fails closed for ${name}`, () => {
  const input = fixture(); mutate(input);
  assert.throws(() => extractManipulationReceipt(input), expectedError);
});

test("counts failed native attempts without leaking their payloads and ignores unrelated later turns", () => {
  const input = fixture(), timeline = events(input, "hr-manipulation");
  timeline.splice(4, 0, { type: "assistant/attempt", time: 1004, data: { turn: 1, step: 1,
    stream: [{ type: "chunk", chunk: { type: "usage", usage: { inputTokens: 1, outputTokens: 0 } } },
      { type: "chunk", chunk: { type: "finish", reason: { kind: "error", failure: { message: secret } } } }] } });
  timeline.push({ type: "assistant/message", time: 9000, data: { turn: 999, step: 1,
    message: { source: { kind: "model", provider: "other", model: "other" } }, stream: [] } });
  timeline.forEach((event, index) => { event.seq = index; });
  const receipt = extractManipulationReceipt(input);
  assert.equal(receipt.agents[2].modelRequestCount, 5);
  assert.equal(receipt.agents[2].failedAttemptCount, 1);
  assert.equal(receipt.agents[2].usage.inputTokens, 41);
  assert.equal(JSON.stringify(receipt).includes(secret), false);
});

test("records corrected pre-dispatch proxy schema errors without counting them as physical retries", () => {
  const input = fixture(); insertRejectedProxy(input);
  const receipt = extractManipulationReceipt(input);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.rejectedProxyCalls.length, 1);
  assert.equal(receipt.rejectedProxyCalls[0].status, "pre-dispatch-schema-rejected");
  assert.equal(receipt.rejectedProxyCalls[0].validationCode, "MANIPULATION_STRUCTURED_GOAL_REQUIRED");
  assert.equal(receipt.rejectedProxyCalls[0].countedAsPhysicalRetry, false);
  assert.equal(receipt.rejectedProxyCalls[0].noMatchingHrInvocation, true);
  assert.match(receipt.rejectedProxyCalls[0].argumentSha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt.manipulation.execution.callId, "physical-call");
  assert.equal(receipt.agents[1].modelRequestCount, 5);
});

test("recognizes structural native INVALID_ARGS and explicit host narrative validation, not generic tool failures", () => {
  const native = fixture();
  insertRejectedProxy(native, { nativeError: { name: "ToolArgsError", code: "INVALID_ARGS" }, message: "Error: invalid arguments: goal is required" });
  assert.equal(extractManipulationReceipt(native).rejectedProxyCalls[0].validationCode, "INVALID_ARGS");
  const narrative = fixture();
  insertRejectedProxy(narrative, { args: { goal, request: "" }, message: "Error: MANIPULATION_NARRATIVE_INVALID: request/context are optional bounded narrative strings" });
  assert.equal(extractManipulationReceipt(narrative).rejectedProxyCalls[0].validationCode, "MANIPULATION_NARRATIVE_INVALID");
  for (const options of [
    { message: "Error: HR_AGENT_FAILED: physical execution failed" },
    { isError: false }, { args: { goal } }, { after: true },
    { nativeError: { name: "ToolOutputError", code: "INVALID_OUTPUT" }, message: "Error: output invalid" },
  ]) {
    const invalid = fixture(); insertRejectedProxy(invalid, options);
    assert.throws(() => extractManipulationReceipt(invalid), /validation|before actual HR dispatch/);
  }
});

test("still rejects two actual HR dispatches even if an earlier proxy result claims schema rejection", () => {
  const input = fixture(); insertRejectedProxy(input);
  const timeline = events(input, "hr-manipulation");
  const invocation = structuredClone(timeline.find((event) => event.type === "user/message"));
  const value = JSON.parse(invocation.data.content[0].text);
  value.invocation.runId = "schema-rejected-proxy:hr-manipulation";
  value.invocation.commandId = "schema-rejected-proxy";
  invocation.data.content[0].text = JSON.stringify(value);
  timeline.splice(2, 0, invocation); timeline.forEach((event, index) => { event.seq = index; });
  assert.throws(() => extractManipulationReceipt(input), /exactly one invocation-correlated/);
});

test("still rejects duplicate physical execute calls after a harmless corrected proxy shape", () => {
  const input = fixture(); insertRejectedProxy(input);
  const timeline = events(input, "hr-manipulation");
  const at = timeline.indexOf(call(input, "hr-manipulation", "execute_manipulation"));
  const duplicate = structuredClone(timeline[at]);
  duplicate.data.callId = "second-physical-call";
  timeline.splice(at + 1, 0, duplicate); timeline.forEach((event, index) => { event.seq = index; });
  assert.throws(() => extractManipulationReceipt(input), /exactly one physical execution/);
});

test("read-only entry fails without creating missing Session artifacts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clawspine-manip-receipt-readonly-"));
  await assert.rejects(readManipulationReceipt({ dshHome: directory, ...fixture() }), /sessions root unavailable/);
  assert.deepEqual(await readdir(directory), []);
});
