#!/usr/bin/env node
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const PLUGINS = ["mission-operator", "mission-agent", "hr-navigation", "hr-safeguard"];
const ROBOT_TOOLS = new Set(["read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot"]);
const TOKEN_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
const TERMINAL_KIND = "clawspine.terminal-result.v1";

/** Only authored errors reach the CLI: never print provider/session payloads. */
export class MissionReceiptError extends Error {}
function requireEvidence(condition, message) {
  if (!condition) throw new MissionReceiptError(message);
}
function record(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function identifier(value) { return typeof value === "string" && /^[A-Za-z0-9_:.\/-]{1,512}$/u.test(value); }
function parsed(value) {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}
export function receiptSessionId(robotId, pluginId) {
  return `clawspine:${createHash("sha256").update(String(Buffer.byteLength(robotId, "utf8")))
    .update(":").update(robotId).update(pluginId).digest("base64url")}`;
}

function indexSession(session, pluginId, robotId) {
  requireEvidence(session?.header?.version === 3, `${pluginId}: native Session v3 required`);
  requireEvidence(session.header.id === receiptSessionId(robotId, pluginId), `${pluginId}: Session identity mismatch`);
  requireEvidence(Array.isArray(session.events), `${pluginId}: Session events unavailable`);
  let header;
  let turn;
  let previousSeq = -1;
  const events = session.events.map((event) => {
    requireEvidence(Number.isSafeInteger(event.seq) && event.seq > previousSeq, `${pluginId}: event sequence is not ordered`);
    previousSeq = event.seq;
    if (event.type === "request/header") header = event.data?.header?.config;
    if (event.type === "turn/start") turn = event.data?.turn;
    return { ...event, receiptTurn: event.data?.turn ?? turn, receiptHeader: header };
  });
  const invocations = events.flatMap((event) => {
    const source = event.data?.source;
    if (event.type !== "user/message" || !(source?.kind === "clawspine-runtime"
      || (source?.kind === "plugin" && source.plugin === "@clawspine/dsh-runtime"))) return [];
    return (event.data.content ?? []).flatMap((block) => {
      const value = block.type === "text" ? parsed(block.text) : undefined;
      return value?.protocol === "clawspine.invocation.v1" && record(value.invocation)
        ? [{ event, value: value.invocation }] : [];
    });
  });
  return { pluginId, sessionId: session.header.id, events, invocations };
}

function unique(values, message) {
  requireEvidence(values.length === 1, message);
  return values[0];
}
function invocation(session, runId, sourceAgentId, sourceSessionId, robotId) {
  const found = unique(session.invocations.filter(({ value }) => value.runId === runId),
    `${session.pluginId}: exactly one authentic correlated invocation required`);
  requireEvidence(found.value.robotId === robotId && found.value.sourceAgentId === sourceAgentId
    && found.value.sourceSessionId === sourceSessionId, `${session.pluginId}: invocation caller identity mismatch`);
  return found;
}
function toolResults(event) {
  const message = event.data?.message;
  if (event.type !== "tool/result" || !Array.isArray(message?.content)) return [];
  if (message.role === "tool" && typeof message.toolCallId === "string") return [message];
  return message.content.filter(block => block.type === "tool-result");
}
function successfulResult(session, call) {
  const found = unique(session.events.flatMap((event) => toolResults(event)
    .filter((block) => block.toolCallId === call.data.callId).map((block) => ({ event, block }))),
  `${session.pluginId}: unique correlated tool result required`);
  requireEvidence(found.event.seq > call.seq && found.event.data?.message?.source?.kind === "tool"
    && found.event.data.message.source.callId === call.data.callId && found.block.isError === false,
  `${session.pluginId}: tool result failed or has mismatched provenance`);
  return found;
}
function callArguments(call, pluginId) {
  const args = parsed(call.data?.arguments);
  requireEvidence(record(args), `${pluginId}: tool arguments are not a JSON object`);
  return args;
}
function nativeCall(session, call, expectedProvider, expectedModel) {
  requireEvidence(identifier(call.data?.callId), `${session.pluginId}: invalid tool call identity`);
  const model = unique(session.events.filter((event) => event.type === "assistant/message"
    && event.seq < call.seq && event.data?.turn === call.data.turn && event.data?.step === call.data.step
    && event.data.message?.content?.some((block) => block.type === "tool-call" && block.id === call.data.callId)),
  `${session.pluginId}: tool call lacks unique native model response`);
  checkRequest(model, session.pluginId, expectedProvider, expectedModel);
  const block = unique(model.data.message.content.filter((value) => value.type === "tool-call" && value.id === call.data.callId),
    `${session.pluginId}: ambiguous model tool call`);
  requireEvidence(block.name === call.data.name && isDeepStrictEqual(parsed(block.arguments), callArguments(call, session.pluginId)),
    `${session.pluginId}: model/tool-call arguments mismatch`);
}
function checkRequest(event, pluginId, expectedProvider, expectedModel) {
  requireEvidence(event.receiptHeader?.provider === expectedProvider && event.receiptHeader?.model === expectedModel,
    `${pluginId}: effective native request provider/model mismatch or missing`);
  requireEvidence(Array.isArray(event.data?.stream), `${pluginId}: durable native model stream missing`);
  if (event.type === "assistant/message") {
    const source = event.data.message?.source;
    requireEvidence(source?.kind === "model" && source.provider === expectedProvider && source.model === expectedModel,
      `${pluginId}: actual model response provenance mismatch`);
  }
}
function terminal(session, inv, toolName, terminalResult, field, expectedState, provider, model) {
  const result = unique(session.events.filter((event) => event.type === "tool/result"
    && event.data?.meta?.kind === TERMINAL_KIND && event.data.meta.correlationId === inv.value.runId),
  `${session.pluginId}: unique correlated terminal result not yet available`);
  const meta = result.data.meta;
  requireEvidence(result.seq > inv.event.seq && result.receiptTurn === inv.event.receiptTurn
    && meta.toolName === toolName && meta.terminalResult === terminalResult
    && meta.parameters?.[field] === inv.value.runId,
  `${session.pluginId}: terminal contract or correlation mismatch`);
  const stateField = toolName === "mission_commit" ? "state"
    : ["navigation_complete", "manipulation_complete"].includes(toolName) ? "status" : "verdict";
  requireEvidence(meta.parameters[stateField] === expectedState,
    `${session.pluginId}: terminal outcome is not the required successful state`);
  const call = unique(session.events.filter((event) => event.type === "tool/call"
    && event.data.callId === result.data.message?.source?.callId && event.data.name === toolName),
  `${session.pluginId}: terminal has no unique native tool call`);
  requireEvidence(call.seq > inv.event.seq && call.seq < result.seq, `${session.pluginId}: terminal tool outside invocation`);
  nativeCall(session, call, provider, model);
  requireEvidence(isDeepStrictEqual(callArguments(call, session.pluginId), meta.parameters),
    `${session.pluginId}: terminal metadata differs from native tool arguments`);
  requireEvidence(successfulResult(session, call).event.seq === result.seq, `${session.pluginId}: terminal result mismatch`);
  return { event: result, call, parameters: meta.parameters, start: inv.event.seq, end: result.seq };
}
function callsIn(session, range, name) {
  return session.events.filter((event) => event.type === "tool/call"
    && event.seq > range.start && event.seq < range.end && (name === undefined || event.data.name === name));
}
function modelEvidence(session, ranges, provider, model) {
  const requests = session.events.filter((event) => ["assistant/message", "assistant/attempt"].includes(event.type)
    && ranges.some(({ start, end }) => event.seq >= start && event.seq <= end));
  requireEvidence(requests.length > 0, `${session.pluginId}: no native model request settlement in correlated run`);
  const usage = {};
  let usageReportedRequests = 0;
  for (const request of requests) {
    checkRequest(request, session.pluginId, provider, model);
    const reported = request.data.usage ?? request.data.stream.find((frame) => frame.type === "chunk" && frame.chunk?.type === "usage")?.chunk?.usage;
    if (record(reported)) {
      usageReportedRequests++;
      for (const key of TOKEN_FIELDS) if (Number.isFinite(reported[key]) && reported[key] >= 0) usage[key] = (usage[key] ?? 0) + reported[key];
    }
  }
  return { pluginId: session.pluginId, sessionId: session.sessionId, provider, model,
    modelRequestCount: requests.length, responseCount: requests.filter(({ type }) => type === "assistant/message").length,
    failedAttemptCount: requests.filter(({ type }) => type === "assistant/attempt").length,
    countBasis: "native assistant/message and assistant/attempt settlements; headers are reused snapshots",
    usageReportedRequests, usage: usageReportedRequests === 0 ? null : usage,
    requestEventSeqs: requests.map(({ seq }) => seq) };
}

/** Shared read-only native evidence primitives; no request or Session mutation. */
export const nativeReceiptEvidence = Object.freeze({ requireEvidence, record, identifier, parsed,
  indexSession, unique, invocation, toolResults, successfulResult, callArguments,
  nativeCall, checkRequest, terminal, callsIn, modelEvidence });

/** Parse only authentic, correlated native v3 events. Never interpret Assistant prose. */
export function extractLiveMissionReceipt({ sessions, missionRunId, robotId = "g1-unit-01",
  expectedProvider = "deepseek-official", expectedModel = "deepseek-flash" }) {
  requireEvidence([missionRunId, robotId, expectedProvider, expectedModel].every(identifier), "invalid receipt identity option");
  const indexed = Object.fromEntries(PLUGINS.map((pluginId) => [pluginId, indexSession(sessions?.[pluginId], pluginId, robotId)]));
  const operator = indexed["mission-operator"], mission = indexed["mission-agent"];
  const navigation = indexed["hr-navigation"], safeguard = indexed["hr-safeguard"];
  const inv = invocation(mission, missionRunId, "mission-operator", operator.sessionId, robotId);
  const missionTerminal = terminal(mission, inv, "mission_commit", "mission-commit", "missionRunId", "completed", expectedProvider, expectedModel);
  const submit = unique(operator.events.flatMap((event) => toolResults(event).flatMap((block) => (block.content ?? [])
    .flatMap((content) => {
      const value = content.type === "text" ? parsed(content.text) : undefined;
      return value?.missionRunId === missionRunId ? [{ event, block, value }] : [];
    }))), "mission-operator: unique durable submit_mission result required");
  const submitCall = unique(operator.events.filter((event) => event.type === "tool/call"
    && event.data.name === "submit_mission" && event.data.callId === submit.block.toolCallId),
  "mission-operator: correlated submit_mission call missing");
  nativeCall(operator, submitCall, expectedProvider, expectedModel);
  successfulResult(operator, submitCall);
  requireEvidence(submit.value.commandId === inv.value.commandId && submit.value.status === "succeeded"
    && submit.value.outcome?.missionRunId === missionRunId && submit.value.outcome?.state === "completed"
    && submit.value.mission?.missionRunId === missionRunId && submit.value.mission?.state === "completed",
  "mission-operator: submit result does not prove the completed Mission identity");
  const operatorStart = unique(operator.events.filter((event) => event.type === "turn/start"
    && event.data.turn === submitCall.data.turn), "mission-operator: native submit turn missing").seq;

  const navigationCall = unique(callsIn(mission, missionTerminal, "invoke_hr_navigation"),
    "mission-agent: this bounded receipt requires exactly one Navigation delegation");
  nativeCall(mission, navigationCall, expectedProvider, expectedModel);
  successfulResult(mission, navigationCall);
  const navigationRunId = `${navigationCall.data.callId}:hr-navigation`;
  const navInv = invocation(navigation, navigationRunId, "mission-agent", mission.sessionId, robotId);
  requireEvidence(navInv.value.commandId === navigationCall.data.callId, "hr-navigation: delegation command mismatch");
  const navTerminal = terminal(navigation, navInv, "navigation_complete", "navigation-complete", "runId", "arrived", expectedProvider, expectedModel);
  const pose = navTerminal.parameters.finalPose;
  requireEvidence(record(pose) && identifier(pose.frame) && [pose.x, pose.y, pose.yaw].every(Number.isFinite),
    "hr-navigation: canonical finalPose is invalid");

  const safetyRanges = [];
  const safetyVerdicts = [];
  function collectSafety(safetyInv, link) {
    const result = terminal(safeguard, safetyInv, "safety_verdict", "safety-verdict", "auditId", "allow", expectedProvider, expectedModel);
    requireEvidence(["low", "medium", "high", "critical"].includes(result.parameters.risk), "hr-safeguard: invalid risk");
    safetyRanges.push(result);
    safetyVerdicts.push({ ...link, auditId: safetyInv.value.runId, verdict: "allow", risk: result.parameters.risk,
      invocationSeq: safetyInv.event.seq, terminalSeq: result.event.seq, terminalCallId: result.call.data.callId });
    return result;
  }
  const approvals = callsIn(mission, missionTerminal, "invoke_hr_safeguard");
  requireEvidence(approvals.length > 0, "mission-agent: explicit Safeguard delegation is missing");
  for (const approval of approvals) {
    nativeCall(mission, approval, expectedProvider, expectedModel);
    const proxy = successfulResult(mission, approval);
    requireEvidence(proxy.event.seq < navigationCall.seq, "mission-agent: Safeguard approval did not precede Navigation delegation");
    const safetyInv = invocation(safeguard, `${approval.data.callId}:hr-safeguard`, "mission-agent", mission.sessionId, robotId);
    requireEvidence(safetyInv.value.commandId === approval.data.callId, "hr-safeguard: Mission command mismatch");
    collectSafety(safetyInv, { kind: "mission-approval", parentCallId: approval.data.callId });
  }

  const robotToolCalls = [];
  const imageInputEvidence = [];
  for (const call of callsIn(navigation, navTerminal).filter((event) => ROBOT_TOOLS.has(event.data.name))) {
    nativeCall(navigation, call, expectedProvider, expectedModel);
    const result = successfulResult(navigation, call);
    const args = callArguments(call, "hr-navigation");
    const allowed = call.data.name === "walk" ? ["x", "y", "speed"] : call.data.name === "turn" ? ["angle", "mode", "speed"] : [];
    requireEvidence(Object.keys(args).every((key) => allowed.includes(key)), "hr-navigation: unexpected robot tool arguments");
    for (const [key, value] of Object.entries(args)) requireEvidence(key === "mode"
      ? ["relative", "absolute"].includes(value) : Number.isFinite(value), "hr-navigation: invalid robot tool argument");
    robotToolCalls.push({ name: call.data.name, callId: call.data.callId, args, callSeq: call.seq, resultSeq: result.event.seq, isError: false });
    for (const content of result.block.content ?? []) if (content.type === "image" && record(content.attachment)) {
      const laterResponse = navigation.events.find((event) => event.type === "assistant/message"
        && event.seq > result.event.seq && event.seq < navTerminal.end);
      const attachment = content.attachment;
      imageInputEvidence.push({ toolCallId: call.data.callId, toolName: call.data.name, resultSeq: result.event.seq,
        evidence: "durable image attachment preceding native model response", wireDeliveryProven: false,
        nextModelResponseSeq: laterResponse?.seq ?? null,
        ...(typeof attachment.mediaType === "string" && /^image\/[a-z0-9.+-]+$/u.test(attachment.mediaType) ? { mediaType: attachment.mediaType } : {}),
        ...Object.fromEntries(["width", "height", "bytes"].filter((key) => Number.isSafeInteger(attachment[key]) && attachment[key] > 0)
          .map((key) => [key, attachment[key]])) });
    }
    if (call.data.name === "walk" || call.data.name === "turn") {
      const safetyInv = unique(safeguard.invocations.filter(({ value }) => value.args?.kind === "actuation"
        && value.args?.proposedInvocation?.commandId === call.data.callId),
      "hr-safeguard: unique asynchronous review of physical intent required");
      const proposed = safetyInv.value.args.proposedInvocation;
      requireEvidence(safetyInv.value.robotId === robotId && safetyInv.value.sourceAgentId === "core:safety-audit"
        && safetyInv.value.sourceSessionId === "core:safety-audit" && proposed.robotId === robotId
        && proposed.sourceSessionId === navigation.sessionId && proposed.sourceAgentId === navigation.sessionId
        && proposed.toolName === (call.data.name === "walk" ? "walk_to" : "turn_to")
        && isDeepStrictEqual(proposed.args, args)
        && safetyInv.value.runId === `${proposed.runId}:${proposed.commandId}`,
      "hr-safeguard: asynchronous physical-intent correlation mismatch");
      collectSafety(safetyInv, { kind: "asynchronous-intent-review", parentCallId: call.data.callId, toolName: call.data.name });
    }
  }
  requireEvidence(robotToolCalls.some(({ name }) => name === "walk" || name === "turn"), "hr-navigation: no physical motion tool result recorded");
  return {
    protocol: "clawspine.live-mission-receipt.v1", ok: true, robotId, missionRunId, navigationRunId,
    mission: { state: "completed", invocationSeq: inv.event.seq, terminalSeq: missionTerminal.event.seq },
    operator: { submitCallId: submitCall.data.callId, resultSeq: submit.event.seq },
    navigation: { status: "arrived", invocationSeq: navInv.event.seq, terminalSeq: navTerminal.event.seq,
      finalPose: { frame: pose.frame, x: pose.x, y: pose.y, yaw: pose.yaw } },
    agents: [modelEvidence(operator, [{ start: operatorStart, end: submit.event.seq }], expectedProvider, expectedModel),
      modelEvidence(mission, [missionTerminal], expectedProvider, expectedModel),
      modelEvidence(navigation, [navTerminal], expectedProvider, expectedModel),
      modelEvidence(safeguard, safetyRanges, expectedProvider, expectedModel)],
    robotToolCalls, imageInputEvidence, safetyVerdicts,
    verificationScope: "Native persisted model/tool/terminal evidence only; independent odometry and stop/cleanup must be verified separately.",
  };
}

/** No AgentLoop, model adapter, Session creation, append, flush, or write handle. */
export async function readLiveMissionReceipt({ dshHome, ...options }) {
  requireEvidence(typeof dshHome === "string" && dshHome.length > 0, "dshHome is required");
  const root = resolve(dshHome, "sessions");
  try { requireEvidence((await stat(root)).isDirectory(), "DSH sessions root is not a directory"); }
  catch { throw new MissionReceiptError("DSH sessions root is unavailable"); }
  const { Context, JsonlSessionPersistence } = await import("../../packages/dsh-runtime/dist/compat/agent-loop.js");
  const ctx = new Context();
  const sessions = {};
  try {
    new JsonlSessionPersistence(ctx, { root });
    for (const pluginId of PLUGINS) {
      let handle;
      try {
        handle = await ctx.sessionPersistence.open(receiptSessionId(options.robotId ?? "g1-unit-01", pluginId), "read");
        const { events } = await handle.read();
        sessions[pluginId] = { header: handle.header, events };
      } catch { throw new MissionReceiptError(`${pluginId}: read-only native Session v3 inspection failed`); }
      finally { await handle?.close(); }
    }
    return extractLiveMissionReceipt({ ...options, sessions });
  } finally { await ctx.fiber.dispose(); }
}

async function main() {
  const options = {};
  const names = { "--dsh-home": "dshHome", "--mission-run-id": "missionRunId", "--robot-id": "robotId",
    "--expected-provider": "expectedProvider", "--expected-model": "expectedModel" };
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = names[process.argv[index]], value = process.argv[index + 1];
    requireEvidence(name !== undefined && typeof value === "string" && !value.startsWith("--") && options[name] === undefined,
      "Usage: read_live_mission_receipt.mjs --dsh-home PATH --mission-run-id ID [--expected-provider ID --expected-model ID]");
    options[name] = value;
  }
  process.stdout.write(`${JSON.stringify(await readLiveMissionReceipt(options), null, 2)}\n`);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`clawspine mission receipt: ${error instanceof MissionReceiptError ? error.message : "native receipt inspection failed"}\n`);
    process.exitCode = 1;
  });
}
