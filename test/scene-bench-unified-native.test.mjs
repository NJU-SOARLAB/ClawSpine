import test from 'node:test';
import assert from 'node:assert/strict';
import { extractUnifiedNativeEvidence } from '../scripts/scene-bench/unified-native-evidence.mjs';
import { receiptSessionId } from '../scripts/ai/read_live_mission_receipt.mjs';

const robotId = 'g1-kitchen', requestId = 'task-rpc-001', objective = '帮我打开冰箱。';
const source = { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' };
const expectedModels = Object.fromEntries(['mission-operator', 'mission-agent', 'hr-navigation', 'hr-manipulation', 'hr-safeguard', 'hr-maintenance', 'vision-observer'].map(id => [id, { provider: source.provider, model: source.model }]));
const sid = plugin => receiptSessionId(robotId, plugin);
const privateSecret = 'PRIVATE_CONFIG_NOT_IN_READER_OUTPUT';

function builder(plugin) {
  const session = { header: { version: 3, id: sid(plugin) }, events: [] };
  let turn = 0, step = 0;
  const push = (type, data) => { const event = { seq: session.events.length, type, time: 1000 + session.events.length, data }; session.events.push(event); return event; };
  push('request/header', { header: { config: { provider: source.provider, model: source.model, apiKey: privateSecret } } });
  const begin = invocation => {
    push('turn/start', { turn: ++turn }); step = 0;
    return push('user/message', invocation ? { source: { kind: 'plugin', plugin: '@clawspine/dsh-runtime' }, content: [{ type: 'text', text: JSON.stringify({ protocol: 'clawspine.invocation.v1', invocation }) }] } : { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: objective }] });
  };
  const tool = (callId, name, args, value, options = {}) => {
    push('step/start', { turn, step: ++step });
    const raw = typeof options.raw === 'string' ? options.raw : JSON.stringify(args);
    const model = push('assistant/message', { turn, step, message: { source, role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: raw }] }, usage: { inputTokens: 2, outputTokens: 1 }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'tool-calls' } } }] });
    const call = push('tool/call', { turn, step, callId, name, arguments: raw });
    const result = push('tool/result', { turn, step, message: { source: { kind: 'tool', callId }, role: 'user', content: [{ type: 'tool-result', toolCallId: callId, isError: options.isError === true, content: [{ type: 'text', text: options.errorText ?? JSON.stringify(value) }] }] }, ...(options.meta ? { meta: options.meta } : {}) });
    push('step/end', { turn, step });
    return { call, result, model };
  };
  const report = (id, name, contract, args, options = {}) => tool(id, name, args, args, { ...options, meta: { kind: 'clawspine.terminal-result.v1', toolName: name, terminalResult: contract, correlationId: args.runId ?? args.missionRunId ?? args.auditId, parameters: args } });
  const end = () => push('turn/end', { turn });
  return { session, push, begin, tool, report, end };
}

function fixture({ refusal = false, coreStatus = 'succeeded', outcome = 'stopped', wholeBody = false } = {}) {
  const hrId = wholeBody ? 'hr-whole-body' : 'hr-manipulation';
  const operator = builder('mission-operator'), mission = builder('mission-agent'), hr = builder(hrId);
  operator.begin();
  if (refusal) {
    operator.push('assistant/message', { turn: 1, step: 1, message: { source, role: 'assistant', content: [{ type: 'text', text: '当前无法操作。' }] }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] }); operator.end();
    return { sessions: { 'mission-operator': operator.session }, robotId, requestId, expectedUserText: objective, trialEpisodeId: 'outer-trial-1', expectedModels };
  }
  const missionRunId = 'mission-001', hrRun = `mission-manip:${hrId}`;
  const report = { runId: hrRun, status: coreStatus === 'failed' ? 'failed' : 'finished', summary: '已停止，实际目标由外部评测检查。', evidenceRefs: ['audit.jsonl'] };
  operator.tool('operator-submit', 'submit_mission', { objective }, { missionRunId, commandId: 'mission-command-1', status: 'succeeded', replayed: false, outcome: { missionRunId, state: 'completed' } });
  operator.end();
  mission.begin({ robotId, runId: missionRunId, commandId: 'mission-command-1', sourceAgentId: 'mission-operator', sourceSessionId: sid('mission-operator'), toolName: 'read_mission_state', args: { objective } });
  mission.tool('mission-manip', wholeBody ? 'invoke_hr_whole_body' : 'invoke_hr_manipulation', { request: '观察并打开冰箱。' }, report);
  mission.report('mission-finish', 'mission_commit', 'mission-commit', { missionRunId, state: 'completed', summary: '任务已结束。' }); mission.end();
  hr.begin({ robotId, runId: hrRun, commandId: 'mission-manip', sourceAgentId: 'mission-agent', sourceSessionId: sid('mission-agent'), toolName: wholeBody ? 'whole_body_goal' : 'manipulation_goal', args: { request: '观察并打开冰箱。' } });
  hr.tool('camera', 'read_camera', {}, { sequence: 2, kind: 'rgb' });
  for (let index = 0; index < 2; index++) {
    const callId = `physical-${index + 1}`, request = wholeBody ? { upperJointPositions: { right_elbow_joint: 0.3 + index * 0.1 }, velocity: { frame: 'body', vx: 0.1, vy: 0, wz: 0 }, durationMs: 1000 } : index === 0 ? { target: { frame: 'world', x: 1, y: 2, yaw: 0 } } : { intent: '打开冰箱门' };
    hr.tool(callId, wholeBody ? 'execute_whole_body' : index === 0 ? 'execute_navigation' : 'execute_manipulation', { ...request, maxDurationMs: 10000 }, {
      protocol: 'clawspine.unified-sim-drain.v1', identity: { robotId, ownerId: 'owner-1', runId: hrRun, sourceSessionId: sid(hrId), episodeId: `episode-${index + 1}`, physicalInvocationId: callId }, executionId: `execution-${index + 1}`,
      controllerQuiescent: true, resourcesReleased: true, outcome, capturedAtMs: 1000, evidenceRef: 'audit.jsonl', measurements: { stableDurationS: 0.5 },
      skill: wholeBody ? 'whole_body' : index === 0 ? 'navigate' : 'manipulate', request, core: { status: coreStatus, commandId: callId, runId: hrRun, finalResources: [], durationMs: 1000 },
    });
  }
  hr.report('hr-report', wholeBody ? 'whole_body_complete' : 'manipulation_report', wholeBody ? 'whole-body-report' : 'manipulation-execution-report', report); hr.end();
  return { sessions: { 'mission-operator': operator.session, 'mission-agent': mission.session, [hrId]: hr.session }, robotId, requestId, expectedUserText: objective, trialEpisodeId: 'outer-trial-1', expectedModels: { ...expectedModels, [hrId]: { provider: source.provider, model: source.model } }, submissionMonotonicMs: 1111 };
}

test('whole-body physical calls require exact native HR/model/host/Core ancestry', () => {
  const input = fixture({ wholeBody: true });
  const evidence = extractUnifiedNativeEvidence(input);
  assert.deepEqual(evidence.executionTerminals.map(x => x.skill), ['whole_body', 'whole_body']);
  assert.equal(evidence.hrReports[0].toolName, 'whole_body_complete');
  assert.equal(evidence.modelRequestCount, 7);
  assert.equal(evidence.semanticGoalJudgment, false);
  input.expectedModels['hr-whole-body'] = { provider: 'codex', model: 'gpt-6-astra' };
  assert.throws(() => extractUnifiedNativeEvidence(input), /model|provider|source/i, 'a configured GPT label cannot relabel DeepSeek-generated tool calls');
});

const resultFor = (input, name, plugin = 'hr-manipulation') => {
  const session = input.sessions[plugin], call = session.events.find(event => event.type === 'tool/call' && event.data.name === name);
  return session.events.find(event => event.type === 'tool/result' && event.data.message.source.callId === call.data.callId);
};
const valueFor = (input, name, fn) => { const block = resultFor(input, name).data.message.content[0].content[0]; const value = JSON.parse(block.text); fn(value); block.text = JSON.stringify(value); };

test('strict native chain admits many sequential physical commands in one HR, not a single task goal receipt', () => {
  const result = extractUnifiedNativeEvidence(fixture());
  assert.equal(result.executionTerminals.length, 2);
  assert.deepEqual(result.executionTerminals.map(value => value.skill), ['navigate', 'manipulate']);
  assert.equal(result.modelRequestCount, 7); // Operator 1 + Mission 2 + HR 4.
  assert.equal(result.semanticGoalJudgment, false);
  assert.equal(result.submission.messageId, requestId);
  assert.equal(JSON.stringify(result).includes(privateSecret), false);
});

test('actual failed/cancelled Core drains remain execution evidence, not success claims', () => {
  for (const [coreStatus, outcome] of [['failed', 'failed'], ['aborted', 'cancelled']]) {
    const result = extractUnifiedNativeEvidence(fixture({ coreStatus, outcome }));
    assert.equal(result.executionTerminals.length, 2);
    assert.ok(result.executionTerminals.every(item => item.core.status === coreStatus && item.outcome === outcome && item.semanticGoalJudgment === false));
  }
});

test('a plain actual model refusal is an observed user trial with zero physical host receipts', () => {
  const result = extractUnifiedNativeEvidence(fixture({ refusal: true }));
  assert.equal(result.executionTerminals.length, 0); assert.equal(result.missionRunId, null);
  assert.equal(result.modelRequestCount, 1);
});

test('a forged assistant JSON receipt has no host authority', () => {
  const input = fixture({ refusal: true }), session = input.sessions['mission-operator'];
  session.events.find(event => event.type === 'assistant/message').data.message.content[0].text = JSON.stringify({ protocol: 'clawspine.unified-sim-drain.v1', resourcesReleased: true, controllerQuiescent: true });
  assert.equal(extractUnifiedNativeEvidence(input).executionTerminals.length, 0);
});

test('failed host tool with receipt-looking body or presentation metadata is never a physical terminal', () => {
  const input = fixture(), result = resultFor(input, 'execute_manipulation');
  result.data.message.content[0].isError = true;
  result.data.meta = { kind: 'clawspine.terminal-result.v1', correlationId: 'mission-manip:hr-manipulation', parameters: { status: 'finished' } };
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.executionTerminals.length, 1);
  assert.equal(evidence.failedToolCalls.at(-1).physicalAdmissionNotProvenAbsent, true);
});

test('failed terminal presentation then corrected actual host report is not a duplicate successful terminal', () => {
  const input = fixture(), events = input.sessions['hr-manipulation'].events;
  const at = events.findIndex(event => event.type === 'tool/call' && event.data.name === 'manipulation_report');
  const chunk = structuredClone(events.slice(at - 2, at + 3));
  for (const event of chunk) {
    if (event.data?.step) event.data.step = 3.5;
    if (event.type === 'assistant/message') event.data.message.content[0].id = 'bad-report';
    if (event.type === 'tool/call') event.data.callId = 'bad-report';
    if (event.type === 'tool/result') { event.data.message.source.callId = 'bad-report'; event.data.message.content[0].toolCallId = 'bad-report'; event.data.message.content[0].isError = true; }
  }
  events.splice(at - 2, 0, ...chunk); events.forEach((event, seq) => { event.seq = seq; });
  assert.equal(extractUnifiedNativeEvidence(input).executionTerminals.length, 2);
});

test('identity/request/Core release changes fail closed', () => {
  for (const mutate of [
    value => { value.identity.robotId = 'other-robot'; },
    value => { value.identity.runId = 'other-hr'; },
    value => { value.identity.sourceSessionId = sid('hr-navigation'); },
    value => { value.identity.physicalInvocationId = 'forged-call'; },
    value => { value.core.commandId = 'other-core'; },
    value => { value.core.runId = 'other-run'; },
    value => { value.core.finalResources = ['arms']; },
    value => { value.request.intent = 'different goal'; },
    value => { value.resourcesReleased = false; },
  ]) { const input = fixture(); valueFor(input, 'execute_manipulation', mutate); assert.throws(() => extractUnifiedNativeEvidence(input)); }
});

test('duplicate host results are rejected even if their receipt JSON is identical', () => {
  const input = fixture(), session = input.sessions['hr-manipulation'], result = resultFor(input, 'execute_manipulation');
  session.events.splice(result.seq + 1, 0, structuredClone(result)); session.events.forEach((event, seq) => { event.seq = seq; });
  assert.throws(() => extractUnifiedNativeEvidence(input), /unique native host result/);
});

test('native model provenance cannot be substituted with a fabricated provider', () => {
  const input = fixture(); input.sessions['hr-manipulation'].events[0].data.header.config.provider = 'scripted-test';
  assert.throws(() => extractUnifiedNativeEvidence(input), /provider\/model/);
});

test('same text under another rpcId, another text, or a second user intervention is rejected', () => {
  for (const change of [
    input => { input.requestId = 'not-this-message'; },
    input => { input.expectedUserText = '另一个任务'; },
    input => { const session = input.sessions['mission-operator']; const original = session.events.find(event => event.type === 'user/message'); const extra = structuredClone(original); extra.data.source.rpcId = 'other-user'; session.events.splice(3, 0, extra); session.events.forEach((event, seq) => { event.seq = seq; }); },
  ]) { const input = fixture(); change(input); assert.throws(() => extractUnifiedNativeEvidence(input)); }
});

test('forged plugin invocation and parent proxy identity mismatch are rejected', () => {
  for (const mutate of [
    value => { value.runId = 'some-other-run'; },
    value => { value.commandId = 'some-other-call'; },
    value => { value.sourceSessionId = 'fake-session'; },
    value => { value.args = { request: 'oracle different plan' }; },
  ]) {
    const input = fixture(), block = input.sessions['hr-manipulation'].events.find(event => event.type === 'user/message').data.content[0], body = JSON.parse(block.text); mutate(body.invocation); block.text = JSON.stringify(body);
    assert.throws(() => extractUnifiedNativeEvidence(input));
  }
});

test('a successful HR report does not itself create any physical execution receipt', () => {
  const input = fixture(), session = input.sessions['hr-manipulation'];
  const names = new Set(['execute_navigation', 'execute_manipulation']);
  const badSteps = new Set(session.events.filter(event => event.type === 'tool/call' && names.has(event.data.name)).map(event => event.data.step));
  session.events = session.events.filter(event => !badSteps.has(event.data?.step)); session.events.forEach((event, seq) => { event.seq = seq; });
  const result = extractUnifiedNativeEvidence(input);
  assert.equal(result.hrReports[0].parameters.status, 'finished');
  assert.equal(result.executionTerminals.length, 0);
});

test('counts real asynchronous Safeguard settlements bound to physical intents, not boot canaries', () => {
  const input = fixture(), safety = builder('hr-safeguard');
  const runId = 'mission-manip:hr-manipulation', auditId = `${runId}:physical-2`;
  safety.begin({ robotId, runId: auditId, commandId: `safety-audit:${auditId}`, sourceAgentId: 'core:safety-audit', sourceSessionId: 'core:safety-audit', toolName: 'safety_review', args: { proposedInvocation: {
    robotId, runId, commandId: 'physical-2', sourceAgentId: 'hr-manipulation', sourceSessionId: sid('hr-manipulation'), toolName: 'execute_manipulation', args: { skill: 'manipulate', request: { intent: '打开冰箱门' } },
  } } });
  safety.report('async-verdict', 'safety_verdict', 'safety-verdict', { auditId, verdict: 'allow', reason: 'Review actual motion', risk: 'medium' }); safety.end();
  safety.begin({ robotId, runId: 'boot-canary', commandId: 'boot', sourceAgentId: 'core:safety-audit', sourceSessionId: 'core:safety-audit', toolName: 'safety_review', args: { kind: 'boot' } });
  safety.report('boot-verdict', 'safety_verdict', 'safety-verdict', { auditId: 'boot-canary', verdict: 'allow', reason: 'Boot only', risk: 'low' }); safety.end();
  input.sessions['hr-safeguard'] = safety.session;
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.modelRequestCount, 8);
  assert.equal(evidence.modelEvidence.find(row => row.pluginId === 'hr-safeguard').modelRequestCount, 1);
  assert.equal(evidence.hrReports.find(row => row.kind === 'asynchronous-intent-review').physicalCallId, 'physical-2');
});

test('duplicate successful HR reports and changed raw model/tool arguments are rejected', () => {
  const input = fixture(), events = input.sessions['hr-manipulation'].events;
  const start = events.findIndex(event => event.type === 'step/start' && event.data.step === 4);
  const clone = structuredClone(events.slice(start, events.length - 1));
  for (const event of clone) {
    if (event.data?.step) event.data.step = 5;
    if (event.type === 'assistant/message') event.data.message.content[0].id = 'second-report';
    if (event.type === 'tool/call') event.data.callId = 'second-report';
    if (event.type === 'tool/result') { event.data.message.source.callId = 'second-report'; event.data.message.content[0].toolCallId = 'second-report'; }
  }
  events.splice(events.length - 1, 0, ...clone); events.forEach((event, seq) => { event.seq = seq; });
  assert.throws(() => extractUnifiedNativeEvidence(input), /duplicate successful host terminals/);
  const changed = fixture();
  changed.sessions['hr-manipulation'].events.find(event => event.type === 'tool/call' && event.data.name === 'execute_manipulation').data.arguments = JSON.stringify({ intent: 'forged intent' });
  assert.throws(() => extractUnifiedNativeEvidence(changed), /arguments mismatch/);
});

test('requests are counted from native settlements including failed attempts, not repeated headers', () => {
  const input = fixture(), events = input.sessions['hr-manipulation'].events;
  events.splice(4, 0, { type: 'request/header', data: { header: { config: expectedModels['hr-manipulation'] } } }, { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error' } } }] } });
  events.forEach((event, seq) => { event.seq = seq; });
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.modelRequestCount, 8);
  assert.equal(evidence.modelEvidence.find(row => row.pluginId === 'hr-manipulation').failedAttemptCount, 1);
});

test('Vision Observer is a real correlated read-only branch with its own model and observation evidence', () => {
  const input = fixture(), vision = builder('vision-observer');
  const events = input.sessions['mission-agent'].events;
  const call = events.find(event => event.type === 'tool/call' && event.data.name === 'invoke_hr_manipulation');
  const model = events.find(event => event.type === 'assistant/message' && event.data.step === call.data.step);
  call.data.name = 'invoke_vision_observer'; model.data.message.content[0].name = call.data.name;
  const runId = 'mission-manip:vision-observer', report = { runId, objects: [], freeSpace: [], summary: '仅报告实际视野。' };
  const result = events.find(event => event.type === 'tool/result' && event.data.message.source.callId === call.data.callId);
  result.data.message.content[0].content[0].text = JSON.stringify(report);
  vision.begin({ robotId, runId, commandId: call.data.callId, sourceAgentId: 'mission-agent', sourceSessionId: sid('mission-agent'), toolName: 'read_camera', args: JSON.parse(call.data.arguments) });
  vision.tool('vision-camera', 'read_camera', {}, { sequence: 4, kind: 'rgb' });
  vision.report('vision-report', 'vision_observation', 'vision-observation', report); vision.end();
  input.sessions['vision-observer'] = vision.session;
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.modelRequestCount, 5);
  assert.equal(evidence.modelEvidence.find(row => row.pluginId === 'vision-observer').modelRequestCount, 2);
  assert.equal(evidence.perceptionCalls[0].pluginId, 'vision-observer');
  assert.equal(evidence.executionTerminals.length, 0);
  delete input.sessions['vision-observer'];
  assert.throws(() => extractUnifiedNativeEvidence(input), /successful parent proxy lacks/);
});

function appendReleaseTree(input) {
  const follow = fixture(), releaseText = '看好了，可以收起来了。', secondRequest = 'neutral-release-rpc';
  const replacements = new Map([
    ['mission-001', 'mission-002'], ['mission-command-1', 'mission-command-2'], ['operator-submit', 'operator-submit-2'],
    ['mission-manip', 'mission-manip-2'], ['mission-finish', 'mission-finish-2'], ['physical-1', 'physical-3'],
    ['physical-2', 'physical-4'], ['episode-1', 'episode-3'], ['episode-2', 'episode-4'],
    ['execution-1', 'execution-3'], ['execution-2', 'execution-4'], ['hr-report', 'hr-report-2'],
    ['camera', 'camera-2'],
  ]);
  // Build a second independently numbered native turn in each same session;
  // edits below apply only to synthetic fixtures, never to actual DSH journals.
  for (const [plugin, original] of Object.entries(follow.sessions)) {
    let serialized = JSON.stringify(original.events.slice(1));
    for (const [left, right] of replacements) serialized = serialized.replaceAll(left, right);
    const appended = JSON.parse(serialized);
    for (const event of appended) {
      if (event.data?.turn) event.data.turn = 2;
      event.time += 10000;
      if (plugin === 'mission-operator' && event.type === 'user/message') { event.data.source.rpcId = secondRequest; event.data.content[0].text = releaseText; }
    }
    const target = input.sessions[plugin].events;
    target.push(...appended); target.forEach((event, seq) => { event.seq = seq; });
  }
  input.allowedUserReleases = [{ kind: 'user-release', requestId: secondRequest, text: releaseText, monotonicMs: 1200 }];
  return input;
}

test('explicit neutral release in same Operator conversation joins its actual second Mission tree', () => {
  const input = appendReleaseTree(fixture()), evidence = extractUnifiedNativeEvidence(input);
  assert.deepEqual(evidence.missionRunIds, ['mission-001', 'mission-002']);
  assert.equal(evidence.missionTrees.length, 2);
  assert.equal(evidence.executionTerminals.length, 4);
  assert.equal(evidence.modelRequestCount, 14);
  assert.equal(evidence.userEvents.length, 1);
  assert.equal(evidence.userEvents[0].sessionId, sid('mission-operator'));
  assert.equal(evidence.userEvents[0].physicsSampleBindingRequired, true);
});

test('undeclared release, forged RPC, wrong text or session cannot authorize continuation', () => {
  for (const mutate of [
    value => { value.allowedUserReleases = []; },
    value => { value.allowedUserReleases[0].requestId = 'forged'; },
    value => { value.allowedUserReleases[0].text = 'wrong text'; },
    value => { value.allowedUserReleases[0].sessionId = sid('hr-manipulation'); },
    value => { const event = value.sessions['mission-operator'].events.find(event => event.type === 'user/message' && event.data.source.rpcId === 'neutral-release-rpc'); const copy = structuredClone(event); value.sessions['hr-manipulation'].events.push(copy); copy.seq = value.sessions['hr-manipulation'].events.length - 1; },
  ]) { const input = appendReleaseTree(fixture()); mutate(input); assert.throws(() => extractUnifiedNativeEvidence(input)); }
});

test('neutral release without actual new Mission host branches creates no invented execution', () => {
  const input = fixture(), operator = input.sessions['mission-operator'];
  const later = fixture({ refusal: true }).sessions['mission-operator'].events.slice(1);
  for (const event of later) { if (event.data?.turn) event.data.turn = 2; if (event.type === 'user/message') { event.data.source.rpcId = 'release-only'; event.data.content[0].text = '看好了，可以收起来了。'; } }
  operator.events.push(...later); operator.events.forEach((event, seq) => { event.seq = seq; });
  input.allowedUserReleases = [{ kind: 'user-release', requestId: 'release-only', text: '看好了，可以收起来了。', monotonicMs: 1200 }];
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.missionTrees.length, 2); assert.equal(evidence.missionTrees[1].missionRunId, null);
  assert.equal(evidence.executionTerminals.length, 2); assert.equal(evidence.modelRequestCount, 8);
});

test('allowlisted same-turn neutral input is observed once and never duplicates the Mission tree', () => {
  const input = fixture(), events = input.sessions['mission-operator'].events;
  const release = { type: 'user/message', data: { source: { kind: 'user', rpcId: 'same-turn-release' }, content: [{ type: 'text', text: '看好了，可以收起来了。' }] } };
  events.splice(events.length - 1, 0, release); events.forEach((event, seq) => { event.seq = seq; });
  input.allowedUserReleases = [{ kind: 'user-release', requestId: 'same-turn-release', text: '看好了，可以收起来了。', monotonicMs: 1200 }];
  const evidence = extractUnifiedNativeEvidence(input);
  assert.equal(evidence.authorizedUserMessages.length, 2);
  assert.equal(evidence.missionTrees.length, 1);
  assert.equal(evidence.executionTerminals.length, 2);
  assert.equal(evidence.modelRequestCount, 7);
  assert.equal(evidence.userEvents.length, 1);
});
