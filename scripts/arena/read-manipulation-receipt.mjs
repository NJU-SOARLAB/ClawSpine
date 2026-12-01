#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { MissionReceiptError, nativeReceiptEvidence as E, receiptSessionId } from "../ai/read_live_mission_receipt.mjs";
import { materializeNativeSubmissionArguments, missionSubmissionValidationReason }
  from "../../packages/mission-operator/dist/submission-validation.js";

const PLUGINS = ["mission-operator", "mission-agent", "hr-manipulation", "hr-safeguard"];
const GOAL_FIELDS = ["taskId", "objectId", "sourceId", "destinationId"];
const RECEIPT_FIELDS = ["runId", "robotId", "status", "objectId", "sourceId", "destinationId", "state", "policy", "evidenceRef", "episodeId", "physicalInvocationId"];
const CHECKS = ["graspObserved", "placementObserved", "releaseObserved", "robotStopped", "resourcesReleased"];
const { requireEvidence: need, unique, record, parsed, identifier } = E;

function validGoal(goal) {
  return record(goal) && Object.keys(goal).length === GOAL_FIELDS.length
    && GOAL_FIELDS.every((field) => identifier(goal[field]));
}
function text(value, label) {
  need(typeof value === "string" && value.trim().length > 0 && value.length <= 8192
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value), `${label}: bounded text required`);
  return value;
}
function canonical(result, label) {
  return unique((result.block.content ?? []).flatMap((block) => {
    const value = block.type === "text" ? parsed(block.text) : undefined;
    return record(value) ? [value] : [];
  }), `${label}: one native tool canonical JSON object required`);
}
function callSummary(call, result) {
  return { name: call.data.name, callId: call.data.callId, callSeq: call.seq,
    resultSeq: result.event.seq, callAtMs: call.time ?? null, resultAtMs: result.event.time ?? null };
}
/** A fixed host guard rejection, rederived from the exact native raw arguments.
 * An error-looking model reply, a generic schema error or domain rejection is
 * never sufficient. This classifier itself has no authority or side effects.
 */
export function operatorPreDispatchSchemaRejection(events, call, result,
  provider = "deepseek-official", model = "deepseek-flash") {
  if (call?.type !== "tool/call" || call.data?.name !== "submit_mission"
    || !identifier(call.data.callId) || typeof call.data.arguments !== "string") return undefined;
  const reason = missionSubmissionValidationReason(materializeNativeSubmissionArguments(call.data.arguments));
  if (reason === undefined) return undefined;
  const { event, block } = result ?? {};
  if (!event || event.type !== "tool/result" || event.seq <= call.seq
    || event.data?.turn !== call.data.turn || event.data?.step !== call.data.step
    || event.data?.message?.source?.kind !== "tool"
    || event.data.message.source.callId !== call.data.callId
    || block?.type !== "tool-result" || block.toolCallId !== call.data.callId || block.isError !== true
    || event.data.error !== undefined || event.data.meta !== undefined
    || !Array.isArray(block.content) || block.content.length !== 1
    || block.content[0]?.type !== "text" || block.content[0].text !== `Error: ${reason}`) return undefined;
  const responses = events.filter(candidate => candidate.type === "assistant/message" && candidate.seq < call.seq
    && candidate.data?.turn === call.data.turn && candidate.data?.step === call.data.step
    && candidate.data?.message?.content?.some(content => content.type === "tool-call" && content.id === call.data.callId));
  if (responses.length !== 1) return undefined;
  const response = responses[0], source = response.data.message.source;
  const header = response.receiptHeader ?? events.filter(candidate => candidate.type === "request/header"
    && candidate.seq < response.seq).at(-1)?.data?.header?.config;
  const toolBlocks = response.data.message.content.filter(content => content.type === "tool-call" && content.id === call.data.callId);
  if (source?.kind !== "model" || source.provider !== provider || source.model !== model
    || header?.provider !== provider || header.model !== model || !Array.isArray(response.data.stream)
    || toolBlocks.length !== 1 || toolBlocks[0].name !== call.data.name
    || toolBlocks[0].arguments !== call.data.arguments) return undefined;
  return { ...callSummary(call, result), status: "pre-dispatch-schema-rejected",
    validationCode: "MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA", validationReason: reason,
    argumentSha256: createHash("sha256").update(call.data.arguments).digest("hex"),
    hostGuardBeforeAdmission: true, countedAsMissionRetry: false, countedAsPhysicalRetry: false };
}

function operatorValidationRejection(operator, call, submitCall, provider, model) {
  const found = unique(operator.events.flatMap(event => E.toolResults(event)
    .filter(block => block.toolCallId === call.data.callId).map(block => ({ event, block }))),
  "mission-operator: rejected submission requires one correlated host failed result");
  const classified = operatorPreDispatchSchemaRejection(operator.events, call, found, provider, model);
  need(classified !== undefined && call.seq < submitCall.seq && found.event.seq < submitCall.seq
    && call.receiptTurn === submitCall.receiptTurn,
  "mission-operator: only proven host pre-dispatch schema rejection before one valid submission may be corrected");
  return classified;
}

/** Only the exact malformed-JSON guard observed before a Safety dispatch.
 * This is not a Safeguard verdict and may never erase an admitted denial.
 */
function safeguardValidationRejection(mission, safeguard, call, firstApproval, provider, model) {
  const raw = call.data?.arguments;
  let malformed = false;
  if (typeof raw === "string" && raw.length > 0) {
    try { JSON.parse(raw); } catch { malformed = true; }
  }
  need(call.data?.name === "invoke_hr_safeguard" && identifier(call.data.callId) && malformed,
    "mission-agent: only malformed raw JSON can qualify as a pre-dispatch Safeguard correction");
  const response = unique(mission.events.filter(event => event.type === "assistant/message"
    && event.seq < call.seq && event.data?.turn === call.data.turn && event.data?.step === call.data.step
    && event.data?.message?.content?.some(block => block.type === "tool-call" && block.id === call.data.callId)),
  "mission-agent: rejected Safeguard call lacks unique native model response");
  E.checkRequest(response, mission.pluginId, provider, model);
  const modelCall = unique(response.data.message.content.filter(block => block.type === "tool-call"
    && block.id === call.data.callId), "mission-agent: ambiguous rejected Safeguard model call");
  need(modelCall.name === call.data.name && modelCall.arguments === raw,
    "mission-agent: rejected Safeguard model/raw-call arguments mismatch");
  const found = unique(mission.events.flatMap(event => E.toolResults(event)
    .filter(block => block.toolCallId === call.data.callId).map(block => ({ event, block }))),
  "mission-agent: rejected Safeguard call requires one correlated host failed result");
  const hostError = "Error: tool arguments must be a JSON object";
  need(call.seq < found.event.seq && found.event.seq < firstApproval.seq
    && call.receiptTurn === firstApproval.receiptTurn && found.event.receiptTurn === call.receiptTurn
    && found.event.data?.turn === call.data.turn && found.event.data?.step === call.data.step
    && Number.isSafeInteger(call.time) && Number.isSafeInteger(found.event.time) && found.event.time >= call.time
    && found.event.data?.message?.source?.kind === "tool"
    && found.event.data.message.source.callId === call.data.callId && found.block.isError === true
    && found.event.data.error === undefined && found.event.data.meta === undefined
    && found.block.content?.length === 1 && found.block.content[0].type === "text"
    && found.block.content[0].text === hostError,
  "mission-agent: only exact host malformed-JSON rejection before the first actual Safeguard approval may be corrected");
  need(!safeguard.invocations.some(({ value }) => value.runId === `${call.data.callId}:hr-safeguard`
    || value.commandId === call.data.callId),
  "mission-agent: a rejected Safeguard shape call must not have any downstream HR invocation");
  return { ...callSummary(call, found), status: "pre-dispatch-schema-rejected",
    validationCode: "TOOL_ARGUMENTS_OBJECT_REQUIRED", hostError,
    argumentSha256: createHash("sha256").update(raw).digest("hex"),
    noMatchingHrInvocation: true, countedAsSafetyReviewRetry: false, countedAsPhysicalRetry: false };
}
/** Mirror only the deterministic pre-dispatch proxy shape guard, not robot policy. */
function proxyShapeViolation(args) {
  const goal = args.goal;
  if (Object.keys(args).some((key) => !["goal", "request", "context"].includes(key))
    || !record(goal) || Object.keys(goal).length !== GOAL_FIELDS.length
    || GOAL_FIELDS.some((key) => typeof goal[key] !== "string" || !goal[key].trim()
      || goal[key].length > 256 || /[\u0000-\u001f\u007f]/u.test(goal[key]))) {
    return "MANIPULATION_STRUCTURED_GOAL_REQUIRED";
  }
  for (const key of ["request", "context"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 8192
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))) return "MANIPULATION_NARRATIVE_INVALID";
  }
  return undefined;
}
function validationRejection(session, call, actualDelegation, provider, model) {
  E.nativeCall(session, call, provider, model);
  const found = unique(session.events.flatMap((event) => E.toolResults(event)
    .filter((block) => block.toolCallId === call.data.callId).map((block) => ({ event, block }))),
  "mission-agent: rejected proxy requires one correlated native failed result");
  need(call.seq < actualDelegation.seq && found.event.seq > call.seq && found.event.seq < actualDelegation.seq
    && found.event.receiptTurn === call.receiptTurn && found.event.data?.message?.source?.kind === "tool"
    && found.event.data.message.source.callId === call.data.callId && found.block.isError === true
    && found.event.data.meta === undefined,
  "mission-agent: correction is allowed only for failed validation before actual HR dispatch");
  const shapeCode = proxyShapeViolation(E.callArguments(call, session.pluginId));
  const error = found.event.data.error;
  const nativeSchemaCode = error?.name === "ToolArgsError" && error?.code === "INVALID_ARGS";
  const hostMessages = (found.block.content ?? []).filter((block) => block.type === "text");
  const hostCode = hostMessages.length === 1
    ? /^Error: (MANIPULATION_STRUCTURED_GOAL_REQUIRED|MANIPULATION_NARRATIVE_INVALID): /u.exec(hostMessages[0].text)?.[1]
    : undefined;
  need(shapeCode !== undefined && (nativeSchemaCode || hostCode === shapeCode),
    "mission-agent: only proven pre-dispatch argument validation failures may be corrected");
  return { ...callSummary(call, found), status: "pre-dispatch-schema-rejected",
    validationCode: nativeSchemaCode ? "INVALID_ARGS" : hostCode,
    argumentSha256: createHash("sha256").update(call.data.arguments).digest("hex"),
    noMatchingHrInvocation: true, countedAsPhysicalRetry: false };
}
function modelEvidence(session, ranges, provider, model) {
  const evidence = E.modelEvidence(session, ranges, provider, model);
  for (const seq of evidence.requestEventSeqs) {
    const event = session.events.find((candidate) => candidate.seq === seq);
    need(event.data.stream.length > 0, `${session.pluginId}: empty native provider stream is not live request evidence`);
  }
  return { ...evidence, nativeModelSourceVerified: true, independentProviderDeliveryProven: false };
}
function validatePolicy(policy) {
  need(record(policy) && ["provider", "model", "controller", "embodiment"].every((field) => identifier(policy[field]))
    && /^[a-f0-9]{64}$/u.test(policy.checkpointSha256 ?? "") && policy.executionMode === "live",
  "hr-manipulation: live VLA policy provenance required");
  need(!/test|offline|scripted|mock/i.test(`${policy.provider} ${policy.model} ${policy.controller}`),
    "hr-manipulation: scripted/test VLA policy cannot pass live acceptance");
}
function validateMeasuredState(state) {
  const pose = state?.objectPose;
  need(state?.grasp === "released" && state?.placement === "at_destination" && state?.robotMotion === "stopped"
    && record(pose) && identifier(pose.frame) && record(pose.position) && record(pose.orientation)
    && [pose.position.x, pose.position.y, pose.position.z, pose.orientation.x,
      pose.orientation.y, pose.orientation.z, pose.orientation.w].every(Number.isFinite),
  "hr-manipulation: released/placed/stopped measured state required");
}

/**
 * Correlate one predeclared task through authentic native v3 events. No assistant
 * prose, canned adapter, arbitrary terminal text, replay, or image alone passes.
 * Independent physical-sample replay and provider HTTP audit remain external.
 */
export function extractManipulationReceipt({ sessions, missionRunId, expectedUserText, expectedGoal,
  expectedEpisodeId, robotId = "g1-arena", expectedProvider = "deepseek-official", expectedModel = "deepseek-flash" }) {
  need([missionRunId, robotId, expectedProvider, expectedModel].every(identifier), "invalid manipulation receipt identity");
  need(expectedProvider === "deepseek-official" && /^deepseek-[a-z0-9._-]+$/iu.test(expectedModel),
    "live acceptance requires the configured official DeepSeek provider, not a scripted/test override");
  text(expectedUserText, "expected user instruction");
  need(validGoal(expectedGoal), "exact predeclared expectedGoal is required");
  need(expectedEpisodeId === undefined || identifier(expectedEpisodeId), "invalid expected episode identity");
  const indexed = Object.fromEntries(PLUGINS.map((pluginId) => [pluginId, E.indexSession(sessions?.[pluginId], pluginId, robotId)]));
  const operator = indexed["mission-operator"], mission = indexed["mission-agent"];
  const manipulation = indexed["hr-manipulation"], safeguard = indexed["hr-safeguard"];
  const inv = E.invocation(mission, missionRunId, "mission-operator", operator.sessionId, robotId);
  const missionDone = E.terminal(mission, inv, "mission_commit", "mission-commit", "missionRunId", "completed", expectedProvider, expectedModel);

  const submit = unique(operator.events.flatMap((event) => E.toolResults(event).flatMap((block) =>
    (block.content ?? []).flatMap((content) => {
      const value = content.type === "text" ? parsed(content.text) : undefined;
      return value?.missionRunId === missionRunId ? [{ event, block, value }] : [];
    }))), "mission-operator: unique correlated submit result required");
  const submitCall = unique(operator.events.filter((event) => event.type === "tool/call"
    && event.data?.name === "submit_mission" && event.data.callId === submit.block.toolCallId),
  "mission-operator: native submit_mission call missing");
  E.nativeCall(operator, submitCall, expectedProvider, expectedModel);
  need(E.successfulResult(operator, submitCall).event.seq === submit.event.seq, "mission-operator: submit result mismatch");
  need(submit.value.commandId === inv.value.commandId && submit.value.status === "succeeded"
    && submit.value.replayed === false && submit.value.outcome?.missionRunId === missionRunId
    && submit.value.outcome?.state === "completed" && submit.value.mission?.missionRunId === missionRunId
    && submit.value.mission?.robotId === robotId && submit.value.mission?.state === "completed",
  "mission-operator: fresh completed Mission identity not proven");
  const turn = submitCall.receiptTurn;
  const user = unique(operator.events.filter((event) => event.type === "user/message"
    && event.data?.source?.kind === "user" && event.receiptTurn === turn && event.seq < submitCall.seq),
  "mission-operator: one authentic user instruction in this native turn required");
  const userText = (user.data.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  need(userText === expectedUserText, "mission-operator: user instruction differs from the predeclared task");
  const operatorCalls = operator.events.filter((event) => event.type === "tool/call" && event.receiptTurn === turn
    && event.data.name === "submit_mission");
  const rejectedOperatorCalls = operatorCalls.filter(call => call !== submitCall).map(call =>
    operatorValidationRejection(operator, call, submitCall, expectedProvider, expectedModel));
  need(missionSubmissionValidationReason(E.callArguments(submitCall, operator.pluginId)) === undefined,
    "mission-operator: the admitted submission must have valid typed host arguments");
  if (rejectedOperatorCalls.length) {
    const since = Math.min(...rejectedOperatorCalls.map(call => call.callAtMs));
    need(mission.invocations.filter(({ event, value }) => value.sourceAgentId === "mission-operator"
      && value.sourceSessionId === operator.sessionId && value.runId !== missionRunId
      && event.time >= since && event.time <= submit.event.time).length === 0,
    "mission-operator: another actual Mission invocation occurred during schema correction");
  }
  const objective = text(E.callArguments(submitCall, operator.pluginId).objective, "submitted objective");
  need(inv.value.args?.objective === objective && submit.value.mission.payload?.objective === objective,
    "mission-operator: submitted objective and persisted Mission payload mismatch");

  const proxyCalls = E.callsIn(mission, missionDone, "invoke_hr_manipulation");
  const correlated = proxyCalls.filter((call) => manipulation.invocations.some(({ value }) =>
    value.runId === `${call.data.callId}:hr-manipulation` || value.commandId === call.data.callId));
  const delegation = unique(correlated,
    "mission-agent: exactly one invocation-correlated Manipulation HR delegation required");
  const rejectedProxyCalls = proxyCalls.filter((call) => call !== delegation).map((call) =>
    validationRejection(mission, call, delegation, expectedProvider, expectedModel));
  E.nativeCall(mission, delegation, expectedProvider, expectedModel);
  const delegationResult = E.successfulResult(mission, delegation);
  need(delegationResult.event.seq < missionDone.call.seq, "mission-agent: Mission committed before Manipulation settled");
  const delegationArgs = E.callArguments(delegation, mission.pluginId);
  need(isDeepStrictEqual(delegationArgs.goal, expectedGoal), "mission-agent: delegated goal differs from the predeclared task");
  const manipulationRunId = `${delegation.data.callId}:hr-manipulation`;
  const hrInv = E.invocation(manipulation, manipulationRunId, "mission-agent", mission.sessionId, robotId);
  need(hrInv.value.commandId === delegation.data.callId && hrInv.value.toolName === "manipulation_goal"
    && isDeepStrictEqual(hrInv.value.args, delegationArgs), "hr-manipulation: trusted delegation identity/goal mismatch");
  const hrDone = E.terminal(manipulation, hrInv, "manipulation_complete", "manipulation-complete", "runId", "completed", expectedProvider, expectedModel);
  need(isDeepStrictEqual(canonical(delegationResult, "Manipulation proxy"), hrDone.parameters),
    "mission-agent: delegated result differs from canonical HR terminal");
  const execute = unique(E.callsIn(manipulation, hrDone, "execute_manipulation"),
    "hr-manipulation: exactly one physical execution required; retries cannot be hidden");
  E.nativeCall(manipulation, execute, expectedProvider, expectedModel);
  const executeArgs = E.callArguments(execute, manipulation.pluginId);
  need(isDeepStrictEqual(executeArgs, { goal: expectedGoal }), "hr-manipulation: execution altered the approved goal or supplied host-owned fields");
  const executionResult = E.successfulResult(manipulation, execute);
  need(executionResult.event.seq < hrDone.call.seq, "hr-manipulation: completion preceded physical/Core receipt");
  const receipt = canonical(executionResult, "physical execution");
  need(receipt.protocol === "clawspine.manipulation-execution-receipt.v1"
    && receipt.runId === manipulationRunId && receipt.robotId === robotId
    && receipt.sourceSessionId === manipulation.sessionId && receipt.physicalInvocationId === execute.data.callId
    && identifier(receipt.episodeId) && identifier(receipt.evidenceRef)
    && Number.isSafeInteger(receipt.completedAtMs) && receipt.completedAtMs >= 0
    && CHECKS.every((key) => receipt.verification?.[key] === true),
  "hr-manipulation: canonical physical/Core receipt is missing, unverified, or incorrectly correlated");
  need(Number.isSafeInteger(execute.time) && Number.isSafeInteger(executionResult.event.time)
    && receipt.completedAtMs >= execute.time && receipt.completedAtMs <= executionResult.event.time,
  "hr-manipulation: canonical receipt completion time lies outside native physical call/result");
  need(expectedEpisodeId === undefined || receipt.episodeId === expectedEpisodeId, "hr-manipulation: episode differs from predeclared attempt");
  for (const field of RECEIPT_FIELDS) need(isDeepStrictEqual(receipt[field], hrDone.parameters[field]),
    `hr-manipulation: terminal ${field} differs from host canonical receipt`);
  need(["objectId", "sourceId", "destinationId"].every((field) => receipt[field] === expectedGoal[field]),
    "hr-manipulation: receipt object/source/destination differs from task");
  validatePolicy(receipt.policy);
  validateMeasuredState(receipt.state);

  const perceptions = [];
  function sceneEvidence(session, range, before) {
    const calls = E.callsIn(session, range, "read_manipulation_state").filter((call) => call.seq < before.seq);
    need(calls.length > 0, `${session.pluginId}: measured scene read before delegation/execution required`);
    let selected;
    for (const call of calls) {
      E.nativeCall(session, call, expectedProvider, expectedModel);
      const result = E.successfulResult(session, call);
      need(result.event.seq < before.seq, `${session.pluginId}: scene perception arrived after action/delegation`);
      const state = canonical(result, session.pluginId);
      need(state.description?.robotId === robotId && state.snapshot?.robotId === robotId
        && Array.isArray(state.description?.goals) && state.description.goals.some((goal) => isDeepStrictEqual(goal, expectedGoal))
        && isDeepStrictEqual(state.description.policy, receipt.policy), `${session.pluginId}: current scene catalog/policy does not support selected goal`);
      need(Number.isSafeInteger(state.snapshot.sequence) && state.snapshot.sequence >= 0
        && Number.isSafeInteger(state.snapshot.capturedAtMs) && state.snapshot.capturedAtMs >= 0
        && Number.isFinite(state.snapshot.simTimeS) && state.snapshot.simTimeS >= 0,
      `${session.pluginId}: measured scene snapshot provenance missing`);
      perceptions.push({ pluginId: session.pluginId, ...callSummary(call, result), kind: "scene-catalog",
        sequence: state.snapshot.sequence, capturedAtMs: state.snapshot.capturedAtMs, simTimeS: state.snapshot.simTimeS,
        exactGoalAvailable: true });
      selected = state;
    }
    return selected;
  }
  sceneEvidence(mission, missionDone, delegation);
  sceneEvidence(manipulation, hrDone, execute);
  const cameras = E.callsIn(manipulation, hrDone, "read_camera").filter((call) => call.seq < execute.seq);
  need(cameras.length > 0, "hr-manipulation: actual camera perception before physical execution required");
  for (const camera of cameras) {
    E.nativeCall(manipulation, camera, expectedProvider, expectedModel);
    const result = E.successfulResult(manipulation, camera);
    need(result.event.seq < execute.seq, "hr-manipulation: camera result arrived after physical execution");
    const images = (result.block.content ?? []).filter((block) => block.type === "image" && record(block.attachment));
    need(images.length > 0 && images.every((block) => /^image\/[a-z0-9.+-]+$/iu.test(block.attachment.mediaType ?? "")),
      "hr-manipulation: camera tool lacks a durable native image attachment");
    const frame = canonical(result, "camera frame");
    need(frame.kind === "rgb" && Number.isSafeInteger(frame.sequence) && frame.sequence >= 0
      && Number.isSafeInteger(frame.capturedAtMs) && frame.capturedAtMs >= 0
      && [frame.width, frame.height].every((value) => Number.isSafeInteger(value) && value > 0),
    "hr-manipulation: camera frame measurement provenance missing");
    const later = unique(manipulation.events.filter((event) => event.type === "assistant/message"
      && event.seq > result.event.seq && event.seq < execute.seq
      && event.data?.message?.content?.some((block) => block.type === "tool-call" && block.id === execute.data.callId)),
    "hr-manipulation: no actual model decision after camera observation");
    perceptions.push({ pluginId: manipulation.pluginId, ...callSummary(camera, result), kind: "camera-image",
      imageAttachmentCount: images.length, sequence: frame.sequence, capturedAtMs: frame.capturedAtMs,
      width: frame.width, height: frame.height, nextActionModelResponseSeq: later.seq, wireDeliveryProven: false });
  }

  const safetyRanges = [], safetyVerdicts = [];
  function collectSafety(safetyInv, link) {
    const done = E.terminal(safeguard, safetyInv, "safety_verdict", "safety-verdict", "auditId", "allow", expectedProvider, expectedModel);
    need(["low", "medium", "high", "critical"].includes(done.parameters.risk), "hr-safeguard: invalid risk category");
    safetyRanges.push(done);
    safetyVerdicts.push({ ...link, auditId: safetyInv.value.runId, verdict: "allow", risk: done.parameters.risk,
      invocationSeq: safetyInv.event.seq, terminalSeq: done.event.seq, terminalCallId: done.call.data.callId });
    return done;
  }
  const safetyCalls = E.callsIn(mission, missionDone, "invoke_hr_safeguard");
  const approvals = safetyCalls.filter(call => safeguard.invocations.some(({ value }) =>
    value.runId === `${call.data.callId}:hr-safeguard` || value.commandId === call.data.callId));
  need(approvals.length > 0, "mission-agent: explicit Safeguard approval missing");
  const rejectedSafetyCalls = safetyCalls.filter(call => !approvals.includes(call)).map(call =>
    safeguardValidationRejection(mission, safeguard, call, approvals[0], expectedProvider, expectedModel));
  if (rejectedSafetyCalls.length) {
    const since = Math.min(...rejectedSafetyCalls.map(call => call.callAtMs));
    const allowedIds = new Set(approvals.map(call => `${call.data.callId}:hr-safeguard`));
    const missionSafety = safeguard.invocations.filter(({ value }) => value.sourceAgentId === "mission-agent"
      && value.sourceSessionId === mission.sessionId);
    need(missionSafety.every(({ event }) => Number.isSafeInteger(event.time))
      && Number.isSafeInteger(delegation.time) && !missionSafety.some(({ event, value }) =>
      event.time >= since && event.time <= delegation.time && !allowedIds.has(value.runId)),
    "mission-agent: hidden actual Safeguard invocation occurred during schema correction or before delegation");
  }
  for (const approval of approvals) {
    E.nativeCall(mission, approval, expectedProvider, expectedModel);
    const result = E.successfulResult(mission, approval);
    need(result.event.seq < delegation.seq, "mission-agent: Safeguard approval did not precede Manipulation delegation");
    const safetyInv = E.invocation(safeguard, `${approval.data.callId}:hr-safeguard`, "mission-agent", mission.sessionId, robotId);
    need(safetyInv.value.commandId === approval.data.callId, "hr-safeguard: approval command mismatch");
    const done = collectSafety(safetyInv, { kind: "mission-approval", parentCallId: approval.data.callId });
    need(isDeepStrictEqual(canonical(result, "Safeguard proxy"), done.parameters), "mission-agent: Safeguard proxy result mismatch");
  }
  const asyncInv = unique(safeguard.invocations.filter(({ value }) => value.args?.kind === "actuation"
    && value.args.proposedInvocation?.commandId === execute.data.callId),
  "hr-safeguard: exactly one asynchronous physical-intent review required");
  const proposed = asyncInv.value.args.proposedInvocation;
  need(asyncInv.value.robotId === robotId && asyncInv.value.sourceAgentId === "core:safety-audit"
    && asyncInv.value.sourceSessionId === "core:safety-audit" && proposed.robotId === robotId
    && proposed.sourceAgentId === "hr-manipulation" && proposed.sourceSessionId === manipulation.sessionId
    && proposed.toolName === "execute_manipulation" && proposed.runId === manipulationRunId
    && isDeepStrictEqual(proposed.args, executeArgs)
    && asyncInv.value.runId === `${manipulationRunId}:${execute.data.callId}`
    && asyncInv.value.args.tool?.name === "execute_manipulation" && asyncInv.value.args.tool?.classification === "actuate"
    && Array.isArray(asyncInv.value.args.tool?.exclusiveResources)
    && isDeepStrictEqual([...asyncInv.value.args.tool.exclusiveResources].sort(), ["arms", "chassis", "hands"]),
  "hr-safeguard: asynchronous physical-intent/Core identity mismatch");
  collectSafety(asyncInv, { kind: "asynchronous-intent-review", parentCallId: execute.data.callId, toolName: "execute_manipulation" });

  const operatorRange = { start: user.seq, end: submit.event.seq };
  for (const [session, range] of [[operator, operatorRange], [mission, missionDone], [manipulation, hrDone]]) {
    for (const call of E.callsIn(session, range)) {
      // Malformed JSON was already checked byte-for-byte against its actual
      // model response above; the generic object-only verifier cannot parse it.
      if (session === operator && rejectedOperatorCalls.some(rejected => rejected.callId === call.data.callId)) continue;
      if (session === mission && rejectedSafetyCalls.some(rejected => rejected.callId === call.data.callId)) continue;
      E.nativeCall(session, call, expectedProvider, expectedModel);
    }
  }
  return {
    protocol: "clawspine.live-manipulation-receipt.v1", ok: true,
    robotId, missionRunId, manipulationRunId, taskId: expectedGoal.taskId, goal: structuredClone(expectedGoal),
    user: { text: userText, sha256: createHash("sha256").update(userText).digest("hex"), eventSeq: user.seq,
      messageId: typeof user.data.id === "string" ? user.data.id : null, turn, sessionId: operator.sessionId,
      recordedSourceKind: "user", ingress: "not-recorded", browserInteractionProven: false,
      ingressNote: "A native user/message does not distinguish browser input from the public native API. Join independent submission/capture evidence." },
    operator: { ...callSummary(submitCall, submit), objective, replayed: false },
    mission: { commandId: inv.value.commandId, state: "completed", invocationSeq: inv.event.seq,
      terminalSeq: missionDone.event.seq, delegation: callSummary(delegation, delegationResult) },
    manipulation: { state: "completed", invocationSeq: hrInv.event.seq, terminalSeq: hrDone.event.seq,
      execution: callSummary(execute, executionResult) },
    rejectedOperatorCalls, rejectedSafetyCalls, rejectedProxyCalls,
    physical: Object.fromEntries(["protocol", ...RECEIPT_FIELDS, "sourceSessionId", "completedAtMs", "verification"]
      .map((field) => [field, structuredClone(receipt[field])])),
    coreIdentity: { commandId: execute.data.callId, runId: manipulationRunId, sourceSessionId: manipulation.sessionId,
      episodeId: receipt.episodeId, resourcesReleased: true, claimBasis: "host-canonical post-Core receipt" },
    nativeVerification: { actualNativeDshUserMessage: true, actualMissionAndManipulationLlmRequests: true,
      hostCanonicalCoreRelease: true, sameEpisodeAndInvocationIdentities: true,
      independentPhysicalReplayRequired: true, independentVideoAuditRequired: true },
    agents: [modelEvidence(operator, [operatorRange], expectedProvider, expectedModel),
      modelEvidence(mission, [missionDone], expectedProvider, expectedModel),
      modelEvidence(manipulation, [hrDone], expectedProvider, expectedModel),
      modelEvidence(safeguard, safetyRanges, expectedProvider, expectedModel)],
    perceptionCalls: perceptions, safetyVerdicts,
    verificationScope: "Trusted native v3 user/model/tool/terminal and canonical post-Core receipt. Physical-sample replay, video completeness and independent provider-side HTTP delivery must be audited separately; no assistant prose is evidence.",
  };
}

/** Read-only official Session backend, never an AgentLoop or a write handle. */
export async function readManipulationReceipt({ dshHome, ...options }) {
  need(typeof dshHome === "string" && dshHome.length > 0, "dshHome is required");
  const root = resolve(dshHome, "sessions");
  try { need((await stat(root)).isDirectory(), "DSH sessions root is not a directory"); }
  catch { throw new MissionReceiptError("DSH sessions root unavailable"); }
  const { Context, JsonlSessionPersistence } = await import("../../packages/dsh-runtime/dist/compat/agent-loop.js");
  const context = new Context();
  const sessions = {};
  try {
    new JsonlSessionPersistence(context, { root });
    for (const pluginId of PLUGINS) {
      let handle;
      try {
        handle = await context.sessionPersistence.open(receiptSessionId(options.robotId ?? "g1-arena", pluginId), "read");
        const { events } = await handle.read();
        sessions[pluginId] = { header: handle.header, events };
      } catch { throw new MissionReceiptError(`${pluginId}: read-only native Session v3 inspection failed`); }
      finally { await handle?.close(); }
    }
    return extractManipulationReceipt({ ...options, sessions });
  } finally { await context.fiber.dispose(); }
}

async function main() {
  const options = {};
  const names = { "--dsh-home": "dshHome", "--mission-run-id": "missionRunId", "--robot-id": "robotId",
    "--expected-provider": "expectedProvider", "--expected-model": "expectedModel", "--expected-user-text": "expectedUserText",
    "--goal-file": "goalFile", "--expected-episode-id": "expectedEpisodeId" };
  for (let index = 2; index < process.argv.length; index += 2) {
    const name = names[process.argv[index]], value = process.argv[index + 1];
    need(name !== undefined && typeof value === "string" && !value.startsWith("--") && options[name] === undefined,
      "Usage: read-manipulation-receipt.mjs --dsh-home PATH --mission-run-id ID --expected-user-text TEXT --goal-file JSON_PATH");
    options[name] = value;
  }
  need(typeof options.goalFile === "string", "--goal-file is required");
  need((await stat(options.goalFile)).size <= 8192, "goal file exceeds size bound");
  options.expectedGoal = JSON.parse(await readFile(options.goalFile, "utf8"));
  delete options.goalFile;
  process.stdout.write(`${JSON.stringify(await readManipulationReceipt(options), null, 2)}\n`);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`clawspine manipulation receipt: ${error instanceof MissionReceiptError ? error.message : "native receipt inspection failed"}\n`);
    process.exitCode = 1;
  });
}
