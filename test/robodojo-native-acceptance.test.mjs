import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCEPTANCE_INSTRUCTION, ACCEPTANCE_SCOPE, auditNativeAcceptance } from '../scripts/robodojo/validate-native.mjs';

function fixture() {
  const records = [];
  const emit = (type, data) => records.push({ event: { seq: records.length + 2, type, data } });
  const text = value => [{ type: 'text', text: JSON.stringify(value) }];
  let next = 0;
  function direct(name, content) {
    const callId = 'call-' + ++next;
    emit('assistant/message', { turn: 1, step: next, message: { source: { kind: 'model' }, content: [{ type: 'tool-call', id: callId, name }] } });
    emit('tool/call', { turn: 1, step: next, callId, name });
    if (content) emit('tool/result', { message: { source: { kind: 'tool', callId }, content: [{ type: 'tool-result', toolCallId: callId, isError: false, content }] } });
    return callId;
  }
  const joint = { requestId: 'dsh:joint', status: 'completed', resourceReleased: true, executedControlCalls: 1, simulatedSeconds: 0.04 };
  const ee = { requestId: 'dsh:ee', status: 'completed', resourceReleased: true, executedControlCalls: 2, simulatedSeconds: 0.08,
    ikResults: [{ status: 'Success' }] };
  direct('read_camera', [{ type: 'image', attachment: { id: 'fixture' } }]);
  direct('read_joint_state', text({ joints: 'synthetic initial fixture' }));
  direct('execute_joint_trajectory', text(joint));
  const rootCallId = direct('code', null);
  emit('tool/ptc-dispatch-start', { rootCallId, subCallId: 'ee-child', name: 'execute_end_effector_trajectory' });
  emit('tool/ptc-dispatch', { rootCallId, subCallId: 'ee-child', name: 'execute_end_effector_trajectory', isError: false, content: text(ee) });
  direct('read_joint_state', text({ joints: 'synthetic final fixture' }));
  const view = { dashboards: [{ visible: true }], cameras: [{ visible: true, complete: true, naturalWidth: 640 }],
    selects: [{ label: 'RGB camera', options: ['cam_head', 'cam_left_wrist', 'cam_right_wrist'].map(value => ({ value })) }] };
  const mission = ACCEPTANCE_INSTRUCTION + '\nPublic wall budget.';
  return { trial: { scope: ACCEPTANCE_SCOPE, taskInstruction: ACCEPTANCE_INSTRUCTION, mission,
    nativeIngress: true, outerRobotActions: 0, nativeUser: { observed: true, userSeq: 1, settled: true, userText: mission },
    nativeEvidence: { modelConfirmed: true, actualModels: [{ provider: 'fixture', model: 'synthetic' }] },
    evaluation: { finalized: true, infrastructurePassed: true, task: 'stack_bowls', taskSuccess: true, score: 1, actionReceipts: [joint, ee] } },
    snapshot: { records }, launch: { recording: { status: 'recorded', source: 'actual-x11-window', framesEncoded: 5, measuredVideo: { durationS: 1 } },
      cleanup: { containerRemoved: true, dshStopped: true, lifecycleStopped: true } }, uiBefore: view, uiAfter: view, videoPresent: true };
}

test('diagnostic never becomes a benchmark score and joins direct/PTC calls to physical receipts', () => {
  const report = auditNativeAcceptance(fixture());
  assert.equal(report.interfaceAccepted, true);
  assert.equal(report.taskSuccess, null);
  assert.equal(report.benchmarkDenominatorContribution, 0);
  assert.equal(report.officialDiagnosticOnly.taskSuccess, true);
  assert.equal(report.officialDiagnosticOnly.usableAsBenchmarkResult, false);
  assert.deepEqual(report.correlatedActions.map(row => row.mode), ['joint', 'ee']);
  assert.equal(report.visualReviewRequired, true);
});

test('assistant claims, unmatched bodies and orphaned PTC results cannot establish execution', () => {
  const f = fixture();
  f.trial.evaluation.actionReceipts[0] = { ...f.trial.evaluation.actionReceipts[0], requestId: 'foreign-request' };
  f.snapshot.records = f.snapshot.records.filter(row => row.event.type !== 'tool/ptc-dispatch-start');
  f.snapshot.records.push({ event: { seq: 999, type: 'assistant/message', data: { message: { source: { kind: 'model' },
    content: [{ type: 'text', text: 'Both joint and EE execution passed.' }] } } } });
  const report = auditNativeAcceptance(f);
  assert.equal(report.interfaceAccepted, false);
  assert.equal(report.checks.jointExecuted, false);
  assert.equal(report.checks.eeExecuted, false);
  assert.equal(report.correlatedActions.length, 0);
});

test('wrong admission scope or outer control is rejected; missing camera/recording remains missing', () => {
  const f = fixture();
  assert.throws(() => auditNativeAcceptance({ ...f, trial: { ...f.trial, scope: 'official-single-episode' } }), /declared native development/);
  assert.throws(() => auditNativeAcceptance({ ...f, trial: { ...f.trial, outerRobotActions: 1 } }), /declared native development/);
  const report = auditNativeAcceptance({ ...f, uiAfter: { ...f.uiAfter, cameras: [] }, videoPresent: false });
  assert.equal(report.interfaceAccepted, false);
  assert.equal(report.taskSuccess, null);
  assert.equal(report.checks.nativeUiThreeCameraSelector, false);
  assert.equal(report.checks.uiRecording, false);
  const missingWrist = auditNativeAcceptance({ ...f, uiAfter: { ...f.uiAfter,
    selects: [{ label: 'RGB camera', options: [{ value: 'cam_head' }, { value: 'cam_left_wrist' }] }] } });
  assert.equal(missingWrist.checks.nativeUiThreeCameraSelector, false);
});
