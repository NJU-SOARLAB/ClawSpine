#!/usr/bin/env node
/** OUTER single-window experiment. No robot action or task-solving code here. */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { connectDshWeb } from '../dsh/web-auth.mjs';
import { startNativeDshWindow } from '../dsh/native-window-recording.mjs';

export const TASK = '把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。';
const safeError = error => String(error?.message ?? error).replace(/https?:\/\/[^\s"']+/g, '[private-url]');
const mono = () => Number(process.hrtime.bigint() / 1000000n);

async function hostStop(connection) {
  const rpcId = randomUUID();
  const response = await connection.fetch('/clawspine-native/stop', { method: 'POST',
    headers: { 'content-type': 'application/json', origin: connection.origin },
    body: JSON.stringify({ type: 'client-request', rpcId, method: 'stop', payload: {} }),
    signal: AbortSignal.timeout(45000) });
  const result = await response.json();
  if (!response.ok || result.rpcId !== rpcId || !result.result?.ok) throw new Error('Independent human stop failed');
  return result.result.value;
}

function turnStatus(snapshot, requestId, previousTurn) {
  const events = snapshot.records.map(row => row.event).filter(Boolean);
  const user = events.find(e => e.type === 'user/message' && e.data?.source?.rpcId === requestId);
  if (!user && previousTurn === undefined) return { observed: false, ended: false };
  const turn = user ? events.filter(e => e.type === 'turn/start' && e.seq < user.seq).at(-1)?.data.turn : previousTurn;
  return { observed: true, turn,
    ended: events.some(e => e.type === 'turn/end' && e.data?.turn === turn && (!user || e.seq > user.seq)),
    extraUserMessages: events.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'user' && user && e.seq > user.seq).length };
}

export async function recordNativeTask(runDir, previousRunDir) {
  process.umask(0o077);
  const state = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8'));
  if (state.agentMode !== 'native' || !state.sessionId || state.stage !== 'interactive') throw new Error('An interactive native RSI deployment is required');
  const output = join(runDir, 'experiment');
  await mkdir(output, { mode: 0o700 }); // one task window per deployment; never overwrite an earlier attempt
  const save = async (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  const previous = previousRunDir ? JSON.parse(await readFile(join(previousRunDir, 'experiment/result.json'), 'utf8')) : null;
  if (previous && (!previous.dispatched || !previous.finalBodyQuiescent || previous.maximumWallSeconds !== 1800 || previous.continuationOf)) throw new Error('Only one stopped original attempt may precede the remaining-budget continuation');
  const maximumWallSeconds = previous ? Math.max(0, Math.floor(1800 - previous.elapsedSeconds)) : 1800;
  if (maximumWallSeconds < 1) throw new Error('The original model-task budget is exhausted');
  const missionText = previous
    ? `这是观测接口修复后的独立续测，场景已回到相同的单箱初始配置。你先前生成的Python模块保留在工作区，旧观测与报告位于previous-attempt。手掌雅可比现已根据实际质心偏移换算到所声明的link origin，并经离线及实测数据核验。请重新获取当前观测；这是环境信息，不是抓取方案。原任务累计30分钟预算还剩${maximumWallSeconds}秒，不是新的30分钟。继续完成：${TASK}`
    : TASK;
  const definition = { schema: 'clawspine.rsi-stage1-trial.v1', scope: 'single-unscored-module-evolution-experiment',
    missionText, originalTask: TASK, maximumWallSeconds, continuationOf: previousRunDir ?? null,
    priorTaskWallSeconds: previous?.elapsedSeconds ?? 0, totalModelTaskAllowanceSeconds: 1800,
    robotId: state.robotId, sessionId: state.sessionId,
    scene: state.scene, expectedModel: { provider: 'codex', model: 'gpt-6-astra' },
    actorModuleChangesAllowed: true, outerRobotActionCallsAllowed: false, outerTaskRetriesAllowed: false,
    semanticGoalJudgment: null, startedAt: null, windowEndsAt: null };
  await save('definition.json', definition);
  const token = (await readFile(state.adminTokenFile, 'utf8')).trim();
  const audit = async () => {
    const response = await fetch('http://127.0.0.1:' + state.backendPort + '/v1/audit-snapshot', {
      headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Private body observation unavailable');
    return response.json();
  };
  const client = await connectArenaDsh(state.webUrl);
  const connection = await connectDshWeb(state.webUrl); await connection.response.body?.cancel();
  const input = createInterface({ input: process.stdin });
  let window, started = false, stopRequested = false, resolveStart, deadlineTimer;
  const start = new Promise(resolveStartPromise => { resolveStart = resolveStartPromise; });
  const requestStop = () => { stopRequested = true; resolveStart(false); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, requestStop);
  input.on('line', async line => {
    const command = line.trim();
    if (command === 'start' && !started) { started = true; resolveStart(true); }
    else if (command === 'stop') requestStop();
    else if (command === 'inspect' && window) console.log(JSON.stringify(await window.inspect()));
    else if (command === 'chat' && window) console.log(JSON.stringify(await window.clickVisibleButton('Chat')));
    else if (command === 'trajectory' && window) console.log(JSON.stringify(await window.clickVisibleButton('Trajectory')));
    else if (command.startsWith('click ') && window) console.log(JSON.stringify(await window.clickVisibleButton(command.slice(6))));
    else if (/^shot [a-zA-Z0-9_-]+\.png$/.test(command) && window) console.log('Screenshot: ' + await window.screenshot(command.slice(5)));
  });
  const result = { ...definition, runDir, output, dispatched: false, actualUserObserved: false, actualTurnEnded: false,
    timedOut: false, endReason: null, errors: [], recording: null, humanStop: null, finalBodyQuiescent: false };
  try {
    window = await startNativeDshWindow({ launchUrl: state.webUrl, sessionId: state.sessionId, robotId: state.robotId, output: join(output, 'browser') });
    await delay(2500);
    await save('window-preflight.json', await window.inspect());
    console.log('READY_FOR_VISUAL_REVIEW ' + await window.screenshot('before-task.png'));
    console.log('Commands: inspect | shot NAME.png | click LABEL | chat | trajectory | start | stop. No task has been sent.');
    if (!await start) { result.endReason = 'cancelled-before-task'; return result; }
    const old = await client.snapshot(state.sessionId, { maxMessages: 500 });
    if (old.records.some(row => row.event?.type === 'user/message' && row.event.data?.source?.kind === 'user')) throw new Error('Task session already contains user messages; use a fresh deployment');
    const view = await window.inspect();
    if (!['rgb', 'third-person'].every(kind => view.cameras.some(image => image.kind === kind && image.visible && image.complete && image.naturalWidth > 0))) throw new Error('Both actual camera panels must be visible before task dispatch');
    const recordingReady = await window.startRecording({ taskId: 'galileo-box-transfer-rsi', durationS: 2100, fps: 15 });
    await save('recording-ready.json', recordingReady);
    const initial = await audit(); await save('before-task-audit.json', initial);
    const requestId = randomUUID(), began = mono();
    result.startedAt = new Date().toISOString(); result.windowEndsAt = new Date(Date.now() + maximumWallSeconds * 1000).toISOString(); result.requestId = requestId;
    deadlineTimer = setTimeout(() => {
      stopRequested = true; result.timedOut = true; result.deadlineStopRequestedAt = new Date().toISOString();
      void client.cancel(state.sessionId).catch(() => {});
      void hostStop(connection).catch(error => result.errors.push('Deadline stop: ' + safeError(error)));
    }, maximumWallSeconds * 1000);
    await save('dispatch-start.json', { ...result, submissionMonotonicMs: began });
    result.dispatched = true; // attempted once; an ambiguous network response is not authorization to retry
    await client.prompt(state.sessionId, missionText, { requestId });
    console.log(`TASK_DISPATCHED: one native user goal; ${maximumWallSeconds}-second wall-clock ceiling.`);
    let lastStatusAt = 0, lastShotAt = 0, observedTurn;
    while (true) {
      const elapsed = mono() - began;
      if (stopRequested || elapsed >= maximumWallSeconds * 1000) { result.timedOut = elapsed >= maximumWallSeconds * 1000; result.endReason = result.timedOut ? 'wall-budget-exhausted' : 'human-or-outer-stop'; break; }
      const snapshot = await client.snapshot(state.sessionId, { maxMessages: 1000, timeoutMs: 15000 });
      const observed = turnStatus(snapshot, requestId, observedTurn); const physical = await audit();
      observedTurn ??= observed.turn;
      result.actualUserObserved ||= observed.observed; result.actualTurnEnded = observed.ended;
      result.extraUserMessages = observed.extraUserMessages ?? 0;
      if (mono() - lastShotAt >= 30000) { await window.screenshot('progress.png'); lastShotAt = mono(); }
      if (mono() - lastStatusAt >= 15000) {
        console.log(JSON.stringify({ elapsedSeconds: Math.round(elapsed / 1000), turnEnded: observed.ended,
          physicalState: physical.execution?.status, simTimeS: physical.simTimeS, lowReflex: physical.execution?.lowReflex?.name })); lastStatusAt = mono();
      }
      const quiet = !physical.execution?.executionId || physical.execution.controllerQuiescent && physical.execution.resourcesReleased;
      if (observed.ended && quiet) {
        const listed = await client.sessions();
        const working = listed.items?.some(item => item.cwd === state.workspace && item.running);
        if (!working) { result.endReason = 'native-turn-ended-and-body-quiescent'; break; }
      }
      await delay(1000);
    }
    result.endedAt = new Date().toISOString(); result.elapsedSeconds = (mono() - began) / 1000;
    await save('task-boundary.json', { endedAt: result.endedAt, elapsedSeconds: result.elapsedSeconds, reason: result.endReason });
    await save('at-boundary-audit.json', await audit());
  } catch (error) { result.errors.push(safeError(error)); result.endReason ??= 'infrastructure-error'; }
  finally {
    clearTimeout(deadlineTimer);
    if (result.dispatched) {
      try { await client.cancel(state.sessionId); } catch (error) { result.errors.push('Native cancel: ' + safeError(error)); }
      try { result.humanStop = await hostStop(connection); } catch (error) { result.errors.push(safeError(error)); }
      try {
        const physical = await audit(); await save('after-stop-audit.json', physical);
        result.finalBodyQuiescent = !physical.execution?.executionId || physical.execution.controllerQuiescent === true && physical.execution.resourcesReleased === true;
      } catch (error) { result.errors.push(safeError(error)); }
      try { await save('native-follow-final.json', await client.snapshot(state.sessionId, { maxMessages: 5000, timeoutMs: 15000 })); } catch (error) { result.errors.push(safeError(error)); }
    }
    if (window) {
      try { await window.screenshot('after-task.png'); result.recording = await window.stopRecording(); }
      catch (error) { result.errors.push('Recording: ' + safeError(error)); }
      result.windowCleanup = await window.close();
    }
    input.close(); client.close();
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, requestStop);
    await save('result.json', result);
    console.log(JSON.stringify({ output, endReason: result.endReason, elapsedSeconds: result.elapsedSeconds,
      finalBodyQuiescent: result.finalBodyQuiescent, recording: result.recording?.status, errors: result.errors, semanticGoalJudgment: null }));
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (![4, 6].includes(process.argv.length) || process.argv[2] !== '--run-dir' || process.argv.length === 6 && process.argv[4] !== '--continue-from') throw new Error('Usage: node scripts/rsi/record-task.mjs --run-dir PRIVATE_INTERACTIVE_RUN [--continue-from PREVIOUS_STOPPED_RUN]');
  recordNativeTask(resolve(process.argv[3]), process.argv[5] ? resolve(process.argv[5]) : undefined).then(result => { if (result.errors.length) process.exitCode = 1; })
    .catch(error => { console.error(safeError(error)); process.exitCode = 1; });
}
