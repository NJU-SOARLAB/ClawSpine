// OUTER-only, read-only DSH v3 journal collector and correlation reader.
// No model invocation, Session write handle, robot tool dispatch or goal judgment.
import { createHash } from 'node:crypto';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { nativeReceiptEvidence as E, receiptSessionId } from '../ai/read_live_mission_receipt.mjs';
import { operatorPreDispatchSchemaRejection } from '../arena/read-manipulation-receipt.mjs';

export const UNIFIED_NATIVE_PLUGINS = Object.freeze(['mission-operator', 'mission-agent', 'hr-navigation', 'hr-manipulation', 'hr-safeguard', 'hr-maintenance', 'vision-observer']);
export const WHOLE_BODY_NATIVE_PLUGINS = Object.freeze(UNIFIED_NATIVE_PLUGINS.map(id => id === 'hr-manipulation' ? 'hr-whole-body' : id));
const SUPPORTED_PLUGINS = [...new Set([...UNIFIED_NATIVE_PLUGINS, ...WHOLE_BODY_NATIVE_PLUGINS])];
const PHYSICAL = { execute_navigation: 'navigate', execute_manipulation: 'manipulate', execute_whole_body: 'whole_body' };
const PROXIES = { invoke_hr_navigation: ['hr-navigation', 'navigation_goal'], invoke_hr_manipulation: ['hr-manipulation', 'manipulation_goal'], invoke_hr_whole_body: ['hr-whole-body', 'whole_body_goal'], invoke_hr_safeguard: ['hr-safeguard', 'safety_review'], invoke_hr_maintenance: ['hr-maintenance', 'read_health_metrics'], invoke_vision_observer: ['vision-observer', 'read_camera'] };
const need = E.requireEvidence;
const canonical = result => E.unique((result.block.content ?? []).flatMap(block => {
  const value = block.type === 'text' ? E.parsed(block.text) : null;
  return E.record(value) ? [value] : [];
}), 'one canonical native host JSON result required');
const hash = value => createHash('sha256').update(value).digest('hex');
const sourceId = plugin => `native-${plugin}`;

function configuration(models, plugin) {
  const value = models?.[plugin];
  need(E.identifier(value?.provider) && E.identifier(value?.model), `${plugin}: explicitly frozen model configuration required`);
  return value;
}

function nativeCall(session, call, models) {
  const { provider, model } = configuration(models, session.pluginId);
  need(E.identifier(call.data?.callId) && typeof call.data.arguments === 'string', `${session.pluginId}: invalid actual tool call`);
  const response = E.unique(session.events.filter(event => event.type === 'assistant/message' && event.seq < call.seq
    && event.data?.turn === call.data.turn && event.data?.step === call.data.step
    && event.data.message?.content?.some(block => block.type === 'tool-call' && block.id === call.data.callId)), `${session.pluginId}: unique native model tool response required`);
  E.checkRequest(response, session.pluginId, provider, model);
  need(response.data.stream.length > 0, `${session.pluginId}: nonempty actual model stream required`);
  const block = E.unique(response.data.message.content.filter(item => item.type === 'tool-call' && item.id === call.data.callId), `${session.pluginId}: duplicate model tool call`);
  need(block.name === call.data.name && block.arguments === call.data.arguments, `${session.pluginId}: model/raw-tool arguments mismatch`);
}

function hostResult(session, call) {
  const result = E.unique(session.events.flatMap(event => E.toolResults(event).filter(block => block.toolCallId === call.data.callId).map(block => ({ event, block }))), `${session.pluginId}: unique native host result required`);
  need(result.event.seq > call.seq && result.event.data?.turn === call.data.turn && result.event.data?.step === call.data.step
    && result.event.data.message?.source?.kind === 'tool' && result.event.data.message.source.callId === call.data.callId
    && typeof result.block.isError === 'boolean', `${session.pluginId}: host result provenance mismatch`);
  return result;
}

function rangeForUser(session, user, allowedRequestIds = new Set()) {
  const start = session.events.filter(event => event.type === 'turn/start' && event.seq < user.seq).at(-1);
  need(Number.isSafeInteger(start?.data?.turn), `${session.pluginId}: native containing turn required`);
  const end = E.unique(session.events.filter(event => event.type === 'turn/end' && event.data?.turn === start.data.turn && event.seq > user.seq), `${session.pluginId}: actual native turn/end required`);
  need(!session.events.some(event => event.type === 'turn/start' && event.seq > start.seq && event.seq < end.seq), `${session.pluginId}: overlapping native turns`);
  const otherUsers = session.events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.seq > start.seq && event.seq < end.seq && event.seq !== user.seq && !allowedRequestIds.has(event.data.source.rpcId));
  need(otherUsers.length === 0, `${session.pluginId}: another native user message changed this fixed trial`);
  return { start: user.seq, end: end.seq, turn: start.data.turn };
}

function rangeForInvocation(session, inv) {
  const range = rangeForUser(session, inv.event);
  need(!session.invocations.some(other => other.event.seq > inv.event.seq && other.event.seq < range.end), `${session.pluginId}: another invocation overlaps this native turn`);
  return range;
}

function successfulTerminal(session, range, runId, toolName, models) {
  const candidates = [];
  for (const call of E.callsIn(session, range, toolName)) {
    nativeCall(session, call, models);
    const result = hostResult(session, call);
    need(result.event.seq < range.end, `${session.pluginId}: terminal host result is outside its native turn`);
    if (result.block.isError) continue; // Failed tool presentation metadata is NOT a terminal.
    const args = E.callArguments(call, session.pluginId), meta = result.event.data?.meta;
    const field = toolName === 'mission_commit' ? 'missionRunId' : toolName === 'safety_verdict' ? 'auditId' : 'runId';
    need(args[field] === runId && meta?.kind === 'clawspine.terminal-result.v1' && meta.correlationId === runId
      && meta.toolName === toolName && isDeepStrictEqual(meta.parameters, args), `${session.pluginId}: successful terminal correlation mismatch`);
    candidates.push({ toolName, callId: call.data.callId, callSeq: call.seq, resultSeq: result.event.seq, parameters: args });
  }
  need(candidates.length <= 1, `${session.pluginId}: duplicate successful host terminals`);
  return candidates[0] ?? null;
}

function physicalReceipt(session, call, result, invocation) {
  const receipt = canonical(result), id = receipt.identity, args = E.callArguments(call, session.pluginId);
  const { maxDurationMs: _budget, ...request } = args;
  need(receipt.protocol === 'clawspine.unified-sim-drain.v1' && receipt.skill === PHYSICAL[call.data.name]
    && isDeepStrictEqual(receipt.request, request), `${session.pluginId}: physical canonical request/protocol mismatch`);
  need(E.record(id) && id.robotId === invocation.robotId && id.runId === invocation.runId
    && id.sourceSessionId === session.sessionId && id.physicalInvocationId === call.data.callId
    && E.identifier(id.episodeId) && E.identifier(id.ownerId), `${session.pluginId}: physical identity does not match the authenticated HR invocation`);
  need(receipt.controllerQuiescent === true && receipt.resourcesReleased === true
    && ['stopped', 'failed', 'cancelled'].includes(receipt.outcome) && E.identifier(receipt.executionId)
    && Number.isSafeInteger(receipt.capturedAtMs) && receipt.capturedAtMs >= 0 && typeof receipt.evidenceRef === 'string' && receipt.evidenceRef
    && E.record(receipt.measurements), `${session.pluginId}: measured physical drain missing`);
  const core = receipt.core;
  need(E.record(core) && ['succeeded', 'failed', 'cancelled', 'aborted'].includes(core.status)
    && core.commandId === call.data.callId && core.runId === invocation.runId
    && Array.isArray(core.finalResources) && core.finalResources.length === 0
    && Number.isFinite(core.durationMs) && core.durationMs >= 0, `${session.pluginId}: actual released Core result mismatch`);
  return {
    physicalInvocationId: id.physicalInvocationId, identity: id, executionId: receipt.executionId,
    skill: receipt.skill, request: receipt.request, outcome: receipt.outcome,
    resourcesReleased: true, controllerQuiescent: true, terminalRecorded: true,
    sourceArtifactId: sourceId(session.pluginId), sessionId: session.sessionId,
    callId: call.data.callId, callSeq: call.seq, resultSeq: result.event.seq,
    core, backendEvidenceRef: receipt.evidenceRef, measurements: receipt.measurements,
    semanticGoalJudgment: false,
  };
}

/** One native turn tree; the public wrapper validates every authorized user event. */
function extractSingleAuthorization({ sessions, robotId, requestId, expectedUserText, trialEpisodeId, expectedModels, submissionMonotonicMs, allowedOperatorRequestIds = [] }) {
  need([robotId, requestId, trialEpisodeId].every(E.identifier), 'invalid fixed native trial identity');
  need(typeof expectedUserText === 'string' && expectedUserText.trim(), 'exact public spoken mission required');
  need(submissionMonotonicMs === undefined || Number.isFinite(submissionMonotonicMs) && submissionMonotonicMs >= 0, 'invalid dispatcher monotonic timestamp');
  const indexed = Object.fromEntries(Object.entries(sessions ?? {}).map(([plugin, value]) => {
    need(SUPPORTED_PLUGINS.includes(plugin), 'unexpected native session plugin');
    return [plugin, E.indexSession(value, plugin, robotId)];
  }));
  const operator = indexed['mission-operator']; need(operator, 'actual native Mission Operator session required');
  const user = E.unique(operator.events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.data.source.rpcId === requestId), 'one exact authenticated native user rpcId required');
  const text = (user.data.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
  need(text === expectedUserText, 'native user text differs from frozen spoken mission');
  const operatorRange = rangeForUser(operator, user, new Set(allowedOperatorRequestIds)), ranges = new Map([['mission-operator', [operatorRange]]]);
  const addRange = (plugin, range) => ranges.set(plugin, [...(ranges.get(plugin) ?? []), range]);
  const calls = E.callsIn(operator, operatorRange, 'submit_mission');
  const submissions = [], failedToolCalls = [], physicalCalls = [], physicalAttempts = [], perceptionCalls = [], hrReports = [], unresolved = [];
  for (const call of calls) {
    nativeCall(operator, call, expectedModels);
    const result = hostResult(operator, call);
    need(result.event.seq < operatorRange.end, 'Operator host result is outside the native user turn');
    if (result.block.isError) { failedToolCalls.push({ pluginId: 'mission-operator', name: call.data.name, callId: call.data.callId, resultSeq: result.event.seq, physicalAdmissionNotProvenAbsent: true }); continue; }
    const value = canonical(result);
    need(E.identifier(value.missionRunId) && E.identifier(value.commandId) && value.replayed === false
      && ['succeeded', 'failed', 'rejected', 'aborted', 'cancelled'].includes(value.status), 'native submit_mission result lacks fresh actual Mission identity');
    submissions.push({ call, result, value });
  }
  need(submissions.length <= 1, 'multiple actual Mission submissions for one fixed user authorization');
  if (calls.length > submissions.length && submissions.length) {
    // Recover only known pre-dispatch shape errors. Unknown failures can have
    // reached the robot; they must never be silently treated as harmless retries.
    for (const call of calls.filter(call => call !== submissions[0].call)) {
      const result = hostResult(operator, call), { provider, model } = configuration(expectedModels, 'mission-operator');
      need(call.seq < submissions[0].call.seq && result.event.seq < submissions[0].call.seq
        && operatorPreDispatchSchemaRejection(operator.events, call, result, provider, model) !== undefined,
      'unproven failed Mission submission cannot be hidden as a schema retry');
    }
  }
  let missionRunId = null, missionReport = null;
  if (submissions.length) {
    const { call: submitCall, value } = submissions[0], mission = indexed['mission-agent'];
    need(mission, 'native Mission session missing after real submission');
    missionRunId = value.missionRunId;
    const inv = E.invocation(mission, missionRunId, 'mission-operator', operator.sessionId, robotId);
    need(inv.value.commandId === value.commandId && inv.value.args?.objective === E.callArguments(submitCall, operator.pluginId).objective, 'Mission invocation does not match actual Operator submission');
    const range = rangeForInvocation(mission, inv); addRange('mission-agent', range);
    missionReport = successfulTerminal(mission, range, missionRunId, 'mission_commit', expectedModels);
    for (const call of E.callsIn(mission, range).filter(call => PROXIES[call.data.name])) {
      nativeCall(mission, call, expectedModels);
      const parentResult = hostResult(mission, call), [plugin, entryTool] = PROXIES[call.data.name];
      need(parentResult.event.seq < range.end, 'Mission proxy result is outside the native invocation turn');
      const child = indexed[plugin], runId = `${call.data.callId}:${plugin}`;
      const candidates = child?.invocations.filter(item => item.value.runId === runId) ?? [];
      if (!candidates.length) {
        need(parentResult.block.isError, `${plugin}: successful parent proxy lacks an authentic child invocation`);
        failedToolCalls.push({ pluginId: 'mission-agent', name: call.data.name, callId: call.data.callId, resultSeq: parentResult.event.seq, matchingChildInvocationObserved: false });
        continue;
      }
      const childInv = E.invocation(child, runId, 'mission-agent', mission.sessionId, robotId);
      need(childInv.value.commandId === call.data.callId && childInv.value.toolName === entryTool, `${plugin}: wrong child entry command`);
      if (plugin !== 'hr-safeguard') need(isDeepStrictEqual(childInv.value.args, E.callArguments(call, mission.pluginId)), `${plugin}: child invocation arguments differ from native Mission call`);
      const childRange = rangeForInvocation(child, childInv); addRange(plugin, childRange);
      const reportTool = plugin === 'hr-navigation' ? 'navigation_report' : plugin === 'hr-manipulation' ? 'manipulation_report' : plugin === 'hr-whole-body' ? 'whole_body_complete' : plugin === 'hr-safeguard' ? 'safety_verdict' : plugin === 'vision-observer' ? 'vision_observation' : null;
      const report = reportTool ? successfulTerminal(child, childRange, runId, reportTool, expectedModels) : null;
      if (report) {
        hrReports.push({ pluginId: plugin, runId, ...report, semanticGoalJudgment: false });
        if (!parentResult.block.isError) need(isDeepStrictEqual(canonical(parentResult), report.parameters), `${plugin}: parent proxy does not carry the actual child report`);
      }
      if (parentResult.block.isError) failedToolCalls.push({ pluginId: 'mission-agent', name: call.data.name, callId: call.data.callId, resultSeq: parentResult.event.seq, matchingChildInvocationObserved: true });
      for (const physical of E.callsIn(child, childRange)) {
        if (!PHYSICAL[physical.data.name] && !['read_camera', 'read_third_person', 'read_whole_body_state', 'read_depth', 'read_pose', 'read_scene'].includes(physical.data.name)) continue;
        nativeCall(child, physical, expectedModels);
        const actual = hostResult(child, physical);
        need(actual.event.seq < childRange.end, `${plugin}: physical/read host result is outside its native turn`);
        if (PHYSICAL[physical.data.name]) physicalAttempts.push({ pluginId: plugin, runId, callId: physical.data.callId, toolName: physical.data.name, args: E.parsed(physical.data.arguments) });
        if (actual.block.isError) { failedToolCalls.push({ pluginId: plugin, name: physical.data.name, callId: physical.data.callId, resultSeq: actual.event.seq, physicalAdmissionNotProvenAbsent: Boolean(PHYSICAL[physical.data.name]) }); continue; }
        if (PHYSICAL[physical.data.name]) {
          need(plugin === 'hr-manipulation' && ['execute_navigation', 'execute_manipulation'].includes(physical.data.name)
            || plugin === 'hr-navigation' && physical.data.name === 'execute_navigation'
            || plugin === 'hr-whole-body' && physical.data.name === 'execute_whole_body', 'physical execution in an unauthorized native Agent');
          physicalCalls.push(physicalReceipt(child, physical, actual, childInv.value));
        } else perceptionCalls.push({ pluginId: plugin, runId, name: physical.data.name, callId: physical.data.callId, callSeq: physical.seq, resultSeq: actual.event.seq, sourceArtifactId: sourceId(plugin), imageAttachments: (actual.block.content ?? []).filter(block => block.type === 'image').map(block => block.attachment), canonical: (actual.block.content ?? []).filter(block => block.type === 'text').map(block => E.parsed(block.text)).filter(E.record) });
      }
    }
  } else if (calls.length) unresolved.push('Operator host failures prevent an exact fresh Mission UUID join; backend motion, if any, remains separately measurable and must not be declared absent.');
  // The platform's asynchronous Safeguard is a real model request too. Bind it
  // to actual model-origin robot intents, not every unrelated boot/canary turn.
  const safety = indexed['hr-safeguard'];
  for (const candidate of safety?.invocations ?? []) {
    const proposed = candidate.value.args?.proposedInvocation;
    const attempt = physicalAttempts.find(call => proposed?.commandId === call.callId && proposed?.runId === call.runId);
    if (!attempt) continue;
    const auditId = `${attempt.runId}:${attempt.callId}`;
    const inv = E.invocation(safety, auditId, 'core:safety-audit', 'core:safety-audit', robotId);
    const { maxDurationMs: _budget, ...request } = attempt.args;
    need(inv.value.commandId === `safety-audit:${auditId}` && inv.value.toolName === 'safety_review'
      && proposed.robotId === robotId && proposed.sourceAgentId === attempt.pluginId
      && proposed.sourceSessionId === receiptSessionId(robotId, attempt.pluginId)
      && proposed.toolName === attempt.toolName && isDeepStrictEqual(proposed.args, { skill: PHYSICAL[attempt.toolName], request }),
    'asynchronous Safeguard invocation is not bound to the actual robot skill intent');
    const range = rangeForInvocation(safety, inv); addRange('hr-safeguard', range);
    const report = successfulTerminal(safety, range, auditId, 'safety_verdict', expectedModels);
    if (report) hrReports.push({ pluginId: 'hr-safeguard', runId: auditId, kind: 'asynchronous-intent-review', physicalCallId: attempt.callId, ...report, semanticGoalJudgment: false });
  }
  const physicalIds = physicalCalls.map(call => call.physicalInvocationId), episodeIds = physicalCalls.map(call => call.identity.episodeId);
  need(new Set(physicalIds).size === physicalIds.length && new Set(episodeIds).size === episodeIds.length, 'duplicate physical host terminal or replayed physical episode');
  const modelEvidence = [...ranges].map(([plugin, selected]) => {
    const session = indexed[plugin], { provider, model } = configuration(expectedModels, plugin);
    const settlements = session.events.filter(event => ['assistant/message', 'assistant/attempt'].includes(event.type) && selected.some(range => event.seq >= range.start && event.seq <= range.end));
    if (!settlements.length) return { pluginId: plugin, sessionId: session.sessionId, provider, model, modelRequestCount: 0, responseCount: 0, failedAttemptCount: 0, requestEventSeqs: [], usage: null };
    for (const event of settlements) need(Array.isArray(event.data?.stream) && (event.type === 'assistant/attempt' || event.data.stream.length > 0), `${plugin}: actual model settlement stream unavailable`);
    return { ...E.modelEvidence(session, selected, provider, model), providerDeliveryIndependentlyProven: false };
  });
  return {
    schemaVersion: 'clawspine.scene-native-evidence.v1', trialEpisodeId, robotId, requestId, missionRunId,
    sourceArtifactId: sourceId('mission-operator'),
    submission: { ingress: 'native-dsh-user', text, sessionId: operator.sessionId, messageId: requestId, sourceArtifactId: sourceId('mission-operator'), nativeUserSeq: user.seq, nativeTurn: operatorRange.turn, nativeTurnEndSeq: operatorRange.end, ...(submissionMonotonicMs === undefined ? {} : { monotonicMs: submissionMonotonicMs }) },
    executionTerminals: physicalCalls, modelEvidence, modelRequestCount: modelEvidence.reduce((sum, row) => sum + row.modelRequestCount, 0),
    missionReport, hrReports, perceptionCalls, failedToolCalls, unresolved,
    physicalCommandReceiptCount: physicalCalls.length, physicalMotionMustBeJoinedFromBackend: true, userEvents: [], semanticReviews: [],
    semanticGoalJudgment: false, verificationScope: 'Actual native user/model/tool/host/Core correlation only; outer physical and semantic evaluation remains separate.',
  };
}

/**
 * One outer trial normally authorizes exactly one native user message. Optional
 * neutral release messages are preregistered dialogue, not implicit permission
 * for arbitrary new goals. Each distinct authorized native turn may submit one
 * fresh Mission; its complete actual host tree is retained in the same trial.
 */
export function extractUnifiedNativeEvidence(options) {
  const { sessions, robotId, requestId, expectedUserText, submissionMonotonicMs, allowedUserReleases = [] } = options;
  need(Array.isArray(allowedUserReleases) && allowedUserReleases.length <= 2, 'at most two explicit preregistered neutral user releases allowed');
  const operator = E.indexSession(sessions?.['mission-operator'], 'mission-operator', robotId);
  const wanted = [{ requestId, text: expectedUserText, monotonicMs: submissionMonotonicMs, kind: 'initial-user-goal' }];
  const ids = new Set([requestId]);
  for (const release of allowedUserReleases) {
    need(E.record(release) && Object.keys(release).every(key => ['requestId', 'text', 'monotonicMs', 'kind'].includes(key))
      && release.kind === 'user-release' && E.identifier(release.requestId) && !ids.has(release.requestId)
      && typeof release.text === 'string' && release.text.trim() && release.text.length <= 512
      && Number.isFinite(release.monotonicMs) && release.monotonicMs >= 0, 'invalid explicit neutral user-release declaration');
    ids.add(release.requestId); wanted.push(release);
  }
  const observed = wanted.map(wantedMessage => {
    const event = E.unique(operator.events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.data.source.rpcId === wantedMessage.requestId), 'declared native user/release rpcId missing from the exact Operator conversation');
    const actualText = (event.data.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
    need(actualText === wantedMessage.text, 'declared native user/release text does not match the actual native message');
    // The same RPC copied into another Agent's user stream is not another grant.
    for (const [plugin, session] of Object.entries(sessions ?? {})) if (plugin !== 'mission-operator') need(!session.events?.some(other => other.type === 'user/message' && other.data?.source?.kind === 'user' && other.data.source.rpcId === wantedMessage.requestId), 'declared user release appeared in a wrong native session');
    return { ...wantedMessage, event, range: rangeForUser(operator, event, ids) };
  });
  for (let index = 1; index < observed.length; index++) need(observed[index].event.seq > observed[index - 1].event.seq
    && (observed[index - 1].monotonicMs === undefined || observed[index].monotonicMs >= observed[index - 1].monotonicMs), 'native neutral releases are not in declared chronological order');
  need(!operator.events.some(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.seq >= observed[0].event.seq && !ids.has(event.data.source.rpcId)), 'unlisted native user input changed this captured outer trial');
  const groups = [];
  for (const message of observed) if (!groups.some(group => group.range.turn === message.range.turn)) groups.push(message);
  const trees = groups.map(group => extractSingleAuthorization({ ...options, requestId: group.requestId, expectedUserText: group.text, submissionMonotonicMs: group.monotonicMs, allowedOperatorRequestIds: [...ids] }));
  const initial = trees[0], executionTerminals = trees.flatMap(tree => tree.executionTerminals), missionRunIds = trees.map(tree => tree.missionRunId).filter(Boolean);
  need(new Set(missionRunIds).size === missionRunIds.length, 'authorized dialogue replayed a prior Mission UUID');
  need(new Set(executionTerminals.map(value => value.physicalInvocationId)).size === executionTerminals.length
    && new Set(executionTerminals.map(value => value.identity.episodeId)).size === executionTerminals.length, 'authorized dialogue replayed a physical command or episode');
  // Each tree has disjoint invocation turns. Refuse overlap instead of silently
  // counting the same durable model settlement twice or overwriting its usage.
  const byPlugin = new Map();
  for (const tree of trees) for (const row of tree.modelEvidence) {
    const old = byPlugin.get(row.pluginId);
    if (!old) { byPlugin.set(row.pluginId, structuredClone(row)); continue; }
    need(old.provider === row.provider && old.model === row.model && old.sessionId === row.sessionId
      && !row.requestEventSeqs.some(seq => old.requestEventSeqs.includes(seq)), 'authorized Mission trees have overlapping or mismatched model evidence');
    for (const field of ['modelRequestCount', 'responseCount', 'failedAttemptCount', 'usageReportedRequests']) old[field] = (old[field] ?? 0) + (row[field] ?? 0);
    old.requestEventSeqs.push(...row.requestEventSeqs);
    if (row.usage) { old.usage ??= {}; for (const [key, value] of Object.entries(row.usage)) old.usage[key] = (old.usage[key] ?? 0) + value; }
  }
  const modelEvidence = [...byPlugin.values()];
  const userEvents = observed.slice(1).map(message => ({ kind: 'user-release', ingress: 'native-dsh-user', requestId: message.requestId, text: message.text,
    monotonicMs: message.monotonicMs, sessionId: operator.sessionId, sourceArtifactId: sourceId('mission-operator'), nativeUserSeq: message.event.seq,
    nativeTurn: message.range.turn, nativeMessageTimeMs: message.event.time, physicsSampleBindingRequired: true }));
  return { ...initial, missionRunIds, executionTerminals, physicalCommandReceiptCount: executionTerminals.length,
    modelEvidence, modelRequestCount: modelEvidence.reduce((sum, row) => sum + row.modelRequestCount, 0),
    authorizedUserMessages: observed.map(message => ({ requestId: message.requestId, kind: message.kind, text: message.text, nativeUserSeq: message.event.seq, nativeTurn: message.range.turn })),
    missionTrees: trees.map(tree => ({ requestId: tree.requestId, missionRunId: tree.missionRunId, missionReport: tree.missionReport, operatorTurn: tree.submission.nativeTurn, physicalInvocationIds: tree.executionTerminals.map(value => value.physicalInvocationId) })),
    hrReports: trees.flatMap(tree => tree.hrReports), perceptionCalls: trees.flatMap(tree => tree.perceptionCalls), failedToolCalls: trees.flatMap(tree => tree.failedToolCalls), unresolved: trees.flatMap(tree => tree.unresolved), userEvents,
    coveredAgentPlugins: modelEvidence.map(row => row.pluginId), coverageBasis: 'Exact authorized user turns and all host-correlated Mission/HR/Vision branches plus matching asynchronous Safeguard; unrelated boot turns excluded.' };
}

/** Read existing native journals with the official persistence read API. */
export async function readUnifiedNativeSessions({ dshHome, robotId, plugins = UNIFIED_NATIVE_PLUGINS }) {
  const root = resolve(dshHome, 'sessions'); need((await stat(root)).isDirectory(), 'native DSH sessions directory unavailable');
  const { Context, JsonlSessionPersistence } = await import('../../packages/dsh-runtime/dist/compat/agent-loop.js');
  const context = new Context(), sessions = {}, unavailable = [];
  try {
    new JsonlSessionPersistence(context, { root });
    for (const plugin of plugins) {
      need(SUPPORTED_PLUGINS.includes(plugin), 'unexpected requested native plugin');
      let handle;
      try { handle = await context.sessionPersistence.open(receiptSessionId(robotId, plugin), 'read'); const { events } = await handle.read(); sessions[plugin] = { header: handle.header, events }; }
      catch { unavailable.push(plugin); }
      finally { await handle?.close(); }
    }
  } finally { await context.fiber.dispose(); }
  need(sessions['mission-operator'], 'actual read-only Mission Operator journal unavailable');
  return { sessions, unavailable };
}

/** Save private full native exports (0600) and an independently derived reader artifact. */
export async function collectUnifiedNativeEvidence({ dshHome, outputDir, plugins = UNIFIED_NATIVE_PLUGINS, ...options }) {
  const { sessions, unavailable } = await readUnifiedNativeSessions({ dshHome, robotId: options.robotId, plugins });
  const output = resolve(outputDir); await mkdir(output, { recursive: false, mode: 0o700 });
  const sourceArtifacts = [];
  for (const [plugin, session] of Object.entries(sessions)) {
    const path = join(output, `${plugin}.native-v3.json`), bytes = `${JSON.stringify(session)}\n`;
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); sourceArtifacts.push({ id: sourceId(plugin), path, sha256: hash(bytes) });
  }
  const evidencePath = join(output, 'native-evidence.json');
  try {
    const evidence = { ...extractUnifiedNativeEvidence({ ...options, sessions }), sourceArtifacts, unavailableSessions: unavailable };
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    return { evidencePath, sourceArtifacts, modelRequestCount: evidence.modelRequestCount, physicalHostReceipts: evidence.executionTerminals.length,
      missionRunId: evidence.missionRunId, missionRunIds: evidence.missionRunIds, authorizedUserMessageCount: evidence.authorizedUserMessages.length,
      coveredAgentPlugins: evidence.coveredAgentPlugins,
      missionAssessmentStates: evidence.missionTrees.map(tree => ({ requestId: tree.requestId, missionRunId: tree.missionRunId, state: tree.missionReport?.parameters?.state ?? null, nativeTerminalRecorded: tree.missionReport !== null })),
      physicalCommandOutcomes: evidence.executionTerminals.map(receipt => ({ physicalInvocationId: receipt.physicalInvocationId, skill: receipt.skill,
        coreStatus: receipt.core.status, bodyOutcome: receipt.outcome, controllerQuiescent: receipt.controllerQuiescent, resourcesReleased: receipt.resourcesReleased, semanticGoalJudgment: false })),
      semanticGoalJudgment: false };
  } catch (error) {
    await writeFile(join(output, 'reader-failure.json'), `${JSON.stringify({ status: 'native-evidence-rejected', sourceArtifacts, unavailableSessions: unavailable, message: error instanceof Error ? error.message : 'native evidence rejected' }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    throw error;
  }
}
