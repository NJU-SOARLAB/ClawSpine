#!/usr/bin/env node
/** Development interface check via one native user message; never a task score. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchDojo, parseDojoOptions, evaluateDojo } from '../launch_dsh_robodojo.mjs';
import { writePrivateJson } from '../arena/launch-support.mjs';

export const ACCEPTANCE_SCOPE = 'development-interface-acceptance';
export const ACCEPTANCE_INSTRUCTION = '请做一次双臂控制连通性检查。读取相机和实际关节、末端状态，分别用关节控制和末端控制短暂保持当前姿态，重新读取状态核对回执后结束。不要操作桌面物体。';
const modes = new Map([['execute_joint_trajectory', 'joint'], ['execute_end_effector_trajectory', 'ee']]);
const json = path => JSON.parse(readFileSync(path, 'utf8'));

/** Keep native model→call→result links; arbitrary assistant JSON is not evidence. */
export function correlatedNativeResults(snapshot, observed) {
  const events = (snapshot?.records ?? []).map(row => row.event).filter(event => event && observed?.observed
    && event.seq > observed.userSeq && (observed.turnEndSeq === undefined || event.seq <= observed.turnEndSeq));
  const models = events.filter(event => event.type === 'assistant/message' && event.data?.message?.source?.kind === 'model');
  const calls = events.filter(event => event.type === 'tool/call' && models.some(model => model.seq < event.seq
    && model.data.turn === event.data?.turn && model.data.step === event.data?.step
    && model.data.message.content?.some(block => block.type === 'tool-call' && block.id === event.data.callId && block.name === event.data.name)));
  const results = [];
  for (const event of events) {
    if (event.type === 'tool/result' && event.data?.message?.source?.kind === 'tool') {
      const call = calls.find(row => row.data.callId === event.data.message.source.callId && row.seq < event.seq);
      if (call) for (const block of event.data.message.content ?? []) {
        if (block.type === 'tool-result' && block.toolCallId === call.data.callId && block.isError === false)
          results.push({ seq: event.seq, callId: call.data.callId, name: call.data.name, content: block.content ?? [] });
      }
    }
    if (event.type === 'tool/ptc-dispatch' && event.data?.isError === false
      && calls.some(call => call.data.callId === event.data.rootCallId && call.seq < event.seq)
      && events.some(start => start.type === 'tool/ptc-dispatch-start' && start.seq < event.seq
        && start.data?.subCallId === event.data.subCallId && start.data.rootCallId === event.data.rootCallId
        && start.data.name === event.data.name)) {
      results.push({ seq: event.seq, callId: event.data.subCallId, name: event.data.name, content: event.data.content ?? [] });
    }
  }
  return results;
}

/** Read-only audit of this diagnostic's own native root and actual body receipts. */
export function auditNativeAcceptance({ trial, snapshot, launch, uiBefore, uiAfter, videoPresent }) {
  if (trial?.scope !== ACCEPTANCE_SCOPE || trial.taskInstruction !== ACCEPTANCE_INSTRUCTION
    || trial.outerRobotActions !== 0 || trial.nativeIngress !== true) throw new Error('Not the declared native development acceptance trial');
  const results = correlatedNativeResults(snapshot, trial.nativeUser);
  const matched = [];
  for (const result of results) {
    const mode = modes.get(result.name); if (!mode) continue;
    for (const block of result.content) {
      if (block.type !== 'text') continue;
      let receipt; try { receipt = JSON.parse(block.text); } catch { continue; }
      const physical = trial.evaluation?.actionReceipts?.find(row => row.requestId === receipt?.requestId);
      if (!physical || receipt.status !== 'completed' || receipt.resourceReleased !== true
        || !(receipt.executedControlCalls > 0) || !(receipt.simulatedSeconds > 0)
        || ['status', 'executedControlCalls', 'simulatedSeconds', 'resourceReleased'].some(key => physical[key] !== receipt[key])) continue;
      matched.push({ mode, name: result.name, seq: result.seq, nativeCallId: result.callId,
        requestId: receipt.requestId, executedControlCalls: receipt.executedControlCalls,
        simulatedSeconds: receipt.simulatedSeconds, resourceReleased: true,
        successfulIkCalls: (physical.ikResults ?? []).filter(row => row.status === 'Success').length });
    }
  }
  const firstActionSeq = Math.min(...matched.map(row => row.seq)), lastActionSeq = Math.max(...matched.map(row => row.seq));
  const stateResults = results.filter(row => row.name === 'read_joint_state');
  const joint = matched.some(row => row.mode === 'joint');
  const ee = matched.some(row => row.mode === 'ee');
  const planner = matched.some(row => row.mode === 'ee' && row.successfulIkCalls > 0);
  const camera = results.some(row => row.name === 'read_camera' && row.content.some(block => block.type === 'image'));
  const stateBefore = stateResults.some(row => row.seq < firstActionSeq);
  const stateAfter = matched.length > 0 && stateResults.some(row => row.seq > lastActionSeq);
  const visible = view => view?.dashboards?.some(row => row.visible) === true
    && view?.cameras?.some(row => row.visible && row.complete && row.naturalWidth > 0) === true
    && ['cam_head', 'cam_left_wrist', 'cam_right_wrist'].every(camera =>
      view?.selects?.some(selector => selector.label === 'RGB camera'
        && selector.options?.some(option => option.value === camera)));
  const recording = launch?.recording ?? launch?.window?.recording;
  const checks = { modelConfirmed: trial.nativeEvidence?.modelConfirmed === true,
    nativeUserMatched: trial.nativeUser?.userText === trial.mission,
    nativeCameraReturned: camera, stateBeforeActions: stateBefore, stateAfterActions: stateAfter,
    jointExecuted: joint, eeExecuted: ee, nativePlannerSucceeded: planner,
    finalizedPhysicalEpisode: trial.evaluation?.finalized === true,
    physicalInfrastructurePassed: trial.evaluation?.infrastructurePassed === true,
    nativeTurnSettled: trial.nativeUser?.settled === true && !trial.timedOut && !trial.interrupted,
    nativeUiThreeCameraSelector: visible(uiBefore) && visible(uiAfter),
    uiRecording: recording?.status === 'recorded' && recording.source === 'actual-x11-window'
      && recording.framesEncoded > 0 && recording.measuredVideo?.durationS > 0 && videoPresent === true,
    ownedServicesStopped: launch?.cleanup?.containerRemoved === true && launch.cleanup.dshStopped === true
      && launch.cleanup.lifecycleStopped === true,
  };
  return { schema: 'clawspine.robodojo-native-acceptance.v1', scope: ACCEPTANCE_SCOPE, taskSuccess: null,
    benchmarkDenominatorContribution: 0, interfaceAccepted: Object.values(checks).every(Boolean), checks,
    missingEvidence: Object.entries(checks).filter(([, passed]) => !passed).map(([key]) => key),
    instruction: ACCEPTANCE_INSTRUCTION, actualModels: trial.nativeEvidence?.actualModels ?? [],
    modelSelection: trial.modelSelection, nativeRequestId: trial.requestId, sessionId: trial.sessionId,
    outerRobotActions: 0, correlatedActions: matched,
    officialDiagnosticOnly: { task: trial.evaluation?.task, taskSuccess: trial.evaluation?.taskSuccess ?? null,
      score: trial.evaluation?.score ?? null, usableAsBenchmarkResult: false },
    recording: recording ?? null, visualReviewRequired: true,
    limitations: ['This is an interface hold check, not successful stacking or a benchmark episode.',
      'Correlated action audit covers this fresh native root, including its Code Mode calls; child-only control is reported as missing coverage.',
      'Holding the requested current posture does not independently establish absence of object interaction.'],
  };
}

export async function validateNative(argv) {
  const cfg = parseDojoOptions(argv);
  if (cfg.evaluate || cfg.prepareOnly || cfg.list || cfg.jointOnly) throw new Error('Native acceptance requires a fresh full joint/EE interactive launch; omit --evaluate, --prepare-only, --list and --joint-only');
  cfg.evaluate = false;
  cfg.recordUi = true;
  let trial;
  const launch = await launchDojo(cfg, { onReady: async ({ state, client, api, signal }) => {
    trial = await evaluateDojo({ client, api, signal, sessionId: state.sessionId, selection: state.modelSelection,
      instruction: ACCEPTANCE_INSTRUCTION, wallSeconds: cfg.wallSeconds, runDir: state.runDir, scope: ACCEPTANCE_SCOPE });
    return { trial };
  } });
  if (!trial) throw new Error('Native development trial was not admitted');
  const video = join(launch.runDir, 'browser/recording/dsh-live.mp4');
  const report = auditNativeAcceptance({ trial, snapshot: json(join(launch.runDir, 'native-session-' + trial.sessionId + '.json')),
    launch, uiBefore: json(join(launch.runDir, 'ui-before.json')), uiAfter: json(join(launch.runDir, 'ui-after.json')),
    videoPresent: existsSync(video) && statSync(video).size > 0 });
  report.artifacts = { runDir: launch.runDir, trial: join(launch.runDir, 'trial-result.json'), video };
  writePrivateJson(join(launch.runDir, 'native-acceptance.json'), report, true);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/robodojo/validate-native.mjs [ordinary dsh:dojo options]\nRuns one recorded native DSH development hold check with both joint and EE interfaces. Inherits the current model. Never contributes a benchmark score.');
  else validateNative(process.argv.slice(2)).then(report => {
    console.log(JSON.stringify({ scope: report.scope, interfaceAccepted: report.interfaceAccepted, taskSuccess: null,
      missingEvidence: report.missingEvidence, report: join(report.artifacts.runDir, 'native-acceptance.json') }, null, 2));
    if (!report.interfaceAccepted) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
