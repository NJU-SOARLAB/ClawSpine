#!/usr/bin/env node
/** Short OUTER UI/transport check only. Never dispatches an LLM prompt or robot motion. */
import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { connectDshWeb, redactDshWebTokens } from '../dsh/web-auth.mjs';
import { startNativeDshWindow } from '../dsh/native-window-recording.mjs';

const run = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node scripts/rsi/smoke-native-root.mjs PRIVATE_RUN_DIRECTORY');
const state = JSON.parse(await readFile(join(run, 'run.json')));
assert.equal(state.stage, 'interactive'); assert.equal(state.agentMode, 'native');
const output = await mkdtemp(join(run, 'root-entry-smoke.')); // retain earlier diagnostic attempts
const save = (name, data) => writeFile(join(output, name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
const report = { schema: 'clawspine.native-root-smoke.v1', startedAt: new Date().toISOString(), run,
  robotId: state.robotId, sessionId: state.sessionId, llmPromptDispatched: false, robotMotionDispatched: false,
  remoteClientCoverage: 'This host reached its own LAN/Tailscale addresses using distinct browser origins; no second-device route/ACL claim.',
  origins: [], error: null };

async function rpc(connection, channel, endpoint, payload = {}) {
  const rpcId = randomUUID();
  const response = await connection.fetch(channel + '/' + endpoint, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: connection.origin },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }) });
  assert.equal(response.status, 200, channel + '/' + endpoint);
  const envelope = await response.json(); assert.equal(envelope.rpcId, rpcId); assert.equal(envelope.result.ok, true);
  return envelope.result.value;
}
function connected(view) { return view.robots.some(robot => robot.robotId === state.robotId && robot.connected === 'true'); }
function robotSession(view) { return view.dashboards.some(dashboard => dashboard.sessionId === state.sessionId && dashboard.visible); }
function cameras(view) { return ['rgb', 'third-person'].every(kind => view.cameras.some(camera => camera.kind === kind && camera.visible && camera.complete && camera.naturalWidth > 0)); }
async function waitView(window, condition, name, seconds = 45) {
  const deadline = Date.now() + seconds * 1000;
  let view;
  while (Date.now() < deadline) {
    view = await window.inspect();
    // The shipped DSH preview notice is presentation setup, not a model/task approval.
    if (/内测声明|Preview disclaimer/i.test(view.bodyText)) {
      const button = view.buttons.find(button => ['继续', 'Continue'].includes(button.text));
      if (button) await window.clickVisibleButton(button.text);
    }
    if (condition(view)) return view;
    await delay(500);
  }
  await save('failed-' + name + '.json', view);
  await window.screenshot('failed-' + name + '.png');
  throw new Error('Visible UI condition timed out: ' + name);
}
function compact(view) { const { bodyText, buttons, ...metadata } = view; return { ...metadata,
  oldRuntimeUnavailable: bodyText.includes('Robot runtime unavailable'),
  humanStopVisible: buttons.some(button => button.text === 'Stop robot' && !button.disabled) }; }

try {
  const entries = state.browserEntries.filter(entry => entry.label === 'Local' || entry.label === 'LAN (eth0)' || entry.label === 'Tailscale');
  assert.equal(entries.length, 3, 'local, physical LAN and Tailscale deployment entries expected for this host smoke');
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index], origin = new URL(entry.rootUrl).origin;
    const item = { label: entry.label, origin, checks: {}, screenshots: [] }; report.origins.push(item);
    const anonymous = await fetch(entry.rootUrl, { redirect: 'manual' });
    item.checks.anonymousRootStatus = anonymous.status; await anonymous.body?.cancel();
    const connection = await connectDshWeb(entry.authenticatedUrl, { allowedOrigins: [origin] });
    await connection.response.body?.cancel();
    const directory = await rpc(connection, '/clawspine-ui', 'robots/list');
    const agents = await rpc(connection, '/clawspine-ui', 'agents/list');
    assert.equal(directory.telemetryAvailable, true);
    const robot = directory.robots.find(robot => robot.robotId === state.robotId);
    assert.equal(robot.synchronized, true); assert.equal(robot.safety.state, 'ACTIVE');
    assert.ok(directory.nativeSessions.some(binding => binding.sessionId === state.sessionId && binding.robotId === state.robotId));
    assert.equal(agents.runtimeAvailable, false); assert.equal(agents.agents.length, 0);
    item.checks.discovery = { telemetryAvailable: true, synchronized: true, safety: robot.safety.state,
      defaultSessionId: state.sessionId, legacyRuntimeAvailable: agents.runtimeAvailable, legacyAgents: agents.agents.length };
    const media = robot.media.filter(media => ['rgb', 'third-person', 'third_person'].includes(media.kind));
    item.checks.media = [];
    for (const source of media) {
      const response = await connection.fetch(source.url); const bytes = (await response.arrayBuffer()).byteLength;
      assert.equal(response.status, 200); assert.ok(bytes > 0);
      const unauthorized = await fetch(new URL(source.url, origin)); await unauthorized.body?.cancel();
      assert.equal(unauthorized.status, 401);
      const crossOrigin = await connection.fetch(source.url, { headers: { origin: 'http://untrusted.example' } });
      await crossOrigin.body?.cancel(); assert.equal(crossOrigin.status, 403);
      item.checks.media.push({ kind: source.kind, status: response.status, bytes, anonymousStatus: unauthorized.status, foreignOriginStatus: crossOrigin.status });
    }
    assert.ok(item.checks.media.length >= 2);
    for (const [label, path] of [['api', '/api/session/list'], ['robotDirectory', '/clawspine-ui/robots/list'], ['modelRoute', '/clawspine/model/not-a-resource']]) {
      const response = await connection.fetch(path, { headers: { origin: 'http://untrusted.example' } });
      await response.body?.cancel(); assert.equal(response.status, 403);
      item.checks[label + 'ForeignOriginStatus'] = response.status;
    }
    let window;
    try {
      // Deliberately no sessionId/robotId options: the root must bootstrap itself.
      window = await startNativeDshWindow({ launchUrl: entry.authenticatedUrl, allowedOrigins: [origin], output: join(output, 'browser-' + index) });
      let view = await waitView(window, view => connected(view) && robotSession(view) && cameras(view), 'initial-' + index);
      assert.equal(view.hash, ''); assert.equal(view.hasAuthQuery, false);
      assert.ok(view.editors.some(editor => !editor.disabled)); assert.ok(compact(view).humanStopVisible);
      assert.equal(compact(view).oldRuntimeUnavailable, false);
      item.checks.initialRoot = compact(view); item.screenshots.push(await window.screenshot('root.png'));
      await window.openRoot();
      view = await waitView(window, view => connected(view) && robotSession(view) && cameras(view), 'bare-root-' + index);
      item.checks.bareRoot = compact(view);
      await window.reload();
      view = await waitView(window, view => connected(view) && robotSession(view) && cameras(view), 'refresh-' + index);
      item.checks.refreshReconnect = compact(view); item.screenshots.push(await window.screenshot('refreshed.png'));
      if (entry.label === 'Local') {
        const newSession = view.buttons.find(button => ['New Session', '新会话'].includes(button.text) || ['New Session', '新会话'].includes(button.ariaLabel));
        assert.ok(newSession, 'Actual native New Session button');
        // Actual UI shows both the top New Session action and an untitled Session
        // row with that text. Choose the first visible button, inspected in root.png.
        assert.equal((await window.clickVisibleButton(newSession.ariaLabel || newSession.text, 0)).clicked, true);
        view = await waitView(window, view => !robotSession(view), 'manual-new-session');
        await delay(2500); assert.equal(robotSession(await window.inspect()), false);
        await window.reload();
        view = await waitView(window, view => connected(view) && !robotSession(view), 'manual-selection-refresh');
        await delay(1500); assert.equal(robotSession(await window.inspect()), false);
        item.checks.manualSelectionSurvivesRefresh = true;
        item.screenshots.push(await window.screenshot('manual-new-session.png'));
        assert.equal((await window.clickVisibleButton('Open native robot session')).clicked, true);
        view = await waitView(window, view => robotSession(view) && cameras(view), 'explicit-return');
        item.checks.explicitNativeReturn = compact(view);
      }
      item.passed = true;
    } finally { if (window) await window.close(); }
    await save('result-in-progress.json', report);
    console.log('Verified native root: ' + origin);
  }
  report.passed = true;
} catch (error) {
  report.error = redactDshWebTokens(String(error?.stack ?? error)); report.passed = false;
  process.exitCode = 1;
} finally {
  report.endedAt = new Date().toISOString(); await save('result.json', report);
  console.log(JSON.stringify({ output, passed: report.passed, error: report.error }, null, 2));
}
