/** A real, isolated Chrome app window for native DSH recording. No robot calls. */
import { spawn, execFile } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { redactDshWebTokens } from './web-auth.mjs';

const exec = promisify(execFile);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const defaultRecorder = fileURLToPath(new URL('../../playground/tools/vla_isaac/record_dsh_window.mjs', import.meta.url));

export function validateWindowOptions(options) {
  const url = new URL(options.launchUrl);
  const selectedOrigin = options.allowedOrigins?.includes(url.origin);
  if (url.href !== 'about:blank' && (url.protocol !== 'http:'
    || !(url.hostname === '127.0.0.1' && url.port === '8889' || selectedOrigin)
    || url.pathname !== '/' || url.username || url.password)) {
    throw new Error('Recording requires the default native DSH origin or an explicitly selected deployment origin (or about:blank component probe)');
  }
  if (!isAbsolute(options.output ?? '') || resolve(options.output) === '/') throw new Error('A new absolute recording workspace is required');
  if (options.sessionId !== undefined || options.robotId !== undefined) {
    if (![options.sessionId, options.robotId].every((value) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value ?? ''))) {
      throw new Error('Native view selection needs an existing sessionId and robotId');
    }
    const fragment = new URLSearchParams(url.hash.slice(1));
    fragment.delete('clawspine-agent');
    fragment.set('clawspine-session', options.sessionId); fragment.set('clawspine-robot', options.robotId);
    url.hash = fragment.toString();
  }
  const width = options.width ?? 2560, height = options.height ?? 1440;
  if (options.softwareWebGL === true && url.href !== 'about:blank') throw new Error('Software WebGL is opt-in for isolated component probes only');
  if (![width, height].every((n) => Number.isInteger(n) && n >= 720 && n <= 3840)) throw new Error('Invalid recording dimensions');
  return { ...options, launchUrl: url.href, output: resolve(options.output), width, height };
}

export function chromeArguments(profile, width, height, softwareWebGL = false) {
  return ['--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-extensions', '--disable-gpu', '--disable-dev-shm-usage', '--password-store=basic',
    '--disable-session-crashed-bubble', '--disable-features=Translate,MediaRouter',
    ...(softwareWebGL ? ['--enable-unsafe-swiftshader'] : []),
    '--window-position=0,0', `--window-size=${width},${height}`, '--kiosk', '--app=about:blank'];
}

export function candidateX11Windows(tree) {
  return [...tree.matchAll(/^\s*(0x[0-9a-f]+)\s+.*?\s(\d+)x(\d+)[+-]\d+[+-]\d+/gmi)]
    .filter((m) => Number(m[2]) >= 720 && Number(m[3]) >= 720).map((m) => m[1]);
}

/** Component probes own a blank profile and may open only their local preview server. */
export function validateComponentPreviewUrl(initialUrl, target) {
  const url = new URL(target);
  if (initialUrl !== 'about:blank' || url.protocol !== 'http:' || url.hostname !== '127.0.0.1'
    || !url.port || url.port === '8889' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Component previews require an owned blank window and a loopback root URL on a separate port');
  }
  return url.href;
}

async function waitUntil(probe, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function textReady(child, stream, pattern, label) {
  return new Promise((done, fail) => {
    let text = '';
    const timer = setTimeout(() => finish(new Error(`${label} did not become ready`)), 30_000);
    const onData = (chunk) => {
      text = (text + chunk).slice(-32_000);
      const match = text.match(pattern);
      if (match) finish(null, match[1]);
    };
    const onError = () => finish(new Error(`${label} could not start`));
    const onClose = () => finish(new Error(`${label} exited before readiness`));
    function finish(error, value) {
      clearTimeout(timer); stream.off('data', onData); child.off('error', onError); child.off('close', onClose);
      error ? fail(error) : done(value);
    }
    stream.on('data', onData); child.once('error', onError); child.once('close', onClose);
  });
}

async function cdpConnection(endpoint) {
  const ws = new WebSocket(endpoint), pending = new Map();
  let nextId = 0;
  await new Promise((done, fail) => {
    const timer = setTimeout(() => { ws.close(); fail(new Error('Chrome connection timeout')); }, 10_000);
    ws.addEventListener('open', () => { clearTimeout(timer); done(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); fail(new Error('Chrome connection failed')); }, { once: true });
  });
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data), item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.error ? item.fail(new Error(`Chrome ${item.method} failed: ${message.error.message}`)) : item.done(message.result);
  });
  ws.addEventListener('close', () => {
    for (const item of pending.values()) { clearTimeout(item.timer); item.fail(new Error('Owned Chrome connection closed')); }
    pending.clear();
  });
  return {
    close: () => ws.close(),
    send: (method, params = {}, sessionId) => new Promise((done, fail) => {
      const id = ++nextId, timer = setTimeout(() => { pending.delete(id); fail(new Error(`Chrome ${method} timed out`)); }, 15_000);
      pending.set(id, { done, fail, timer, method });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
  };
}

async function stopOwned(child) {
  if (!child?.pid) return;
  const signal = (kind) => { try { process.kill(-child.pid, kind); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
  signal('SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise((done) => child.once('close', done)), delay(3000)]);
  }
  signal('SIGKILL'); // remaining descendants are in this newly-created process group only
}

/**
 * Call before dispatch. Inspect/screenshot first, then startRecording().
 * Authentication stays in navigation memory and this helper's fresh profile;
 * no user profile, cookie store, credential field, or private application state is read.
 * close() owns only its fresh Chrome/Xvfb/recorder groups and temporary profile.
 */
export async function startNativeDshWindow(input) {
  const options = validateWindowOptions(input);
  await mkdir(options.output, { mode: 0o700 });
  const profile = await mkdtemp(join(tmpdir(), 'clawspine-dsh-video-'));
  let xvfb, chrome, cdp, recorder, recorderDone, sessionId, windowId, stopped = false;
  const report = { schema: 'clawspine.native-dsh-window.v1', startedAtMs: Date.now(),
    source: options.launchUrl.startsWith('about:blank') ? 'blank-component-probe' : 'native-dsh-web',
    origin: options.launchUrl.startsWith('about:blank') ? 'about:blank' : new URL(options.launchUrl).origin,
    requestedSize: { width: options.width, height: options.height }, privateProfile: true,
    cpuBrowserRendering: true, authUrlRecorded: false, audio: false, processes: {}, closedAtMs: null };
  const save = () => writeFile(join(options.output, 'window.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (result.exceptionDetails) throw new Error('Native page inspection failed');
    return result.result.value;
  };
  async function stopRecording() {
    if (!recorder) return undefined;
    if (recorder.exitCode === null && recorder.signalCode === null) recorder.kill('SIGINT');
    await recorderDone;
    const measured = JSON.parse(await readFile(join(options.output, 'recording', 'recording.json'), 'utf8'));
    report.recording = measured;
    await save();
    return measured;
  }
  async function close() {
    if (stopped) return report;
    stopped = true;
    try { await stopRecording(); } catch (error) { report.recordingError = redactDshWebTokens(error.message); }
    cdp?.close();
    for (const child of [recorder, chrome, xvfb]) await stopOwned(child);
    await rm(profile, { recursive: true, force: true });
    report.closedAtMs = Date.now(); report.temporaryProfileRemoved = true;
    await save();
    return report;
  }
  try {
    xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', `${options.width}x${options.height}x24`, '-nolisten', 'tcp'],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    xvfb.stderr.resume();
    const display = ':' + await textReady(xvfb, xvfb.stdout, /^(\d+)\s*$/m, 'owned X11 display');
    report.display = display; report.processes.xvfb = xvfb.pid;
    const env = { ...process.env, DISPLAY: display }; delete env.XAUTHORITY;
    chrome = spawn(options.chromePath ?? '/usr/bin/google-chrome', chromeArguments(profile, options.width, options.height, options.softwareWebGL === true),
      { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const endpoint = await textReady(chrome, chrome.stderr, /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/, 'owned Chrome');
    chrome.stderr.resume(); report.processes.chrome = chrome.pid;
    cdp = await cdpConnection(endpoint);
    const target = await waitUntil(async () => {
      const targets = await cdp.send('Target.getTargets');
      report.startupTargets = targets.targetInfos.map(({ type, url }) => ({ type, url: redactDshWebTokens(url) }));
      const pages = targets.targetInfos.filter((value) => value.type === 'page');
      // Chrome may resolve --app=about:blank to its fresh-profile new-tab page.
      // Only one page is allowed in this owned profile; navigate that real page.
      return pages.length === 1 ? pages[0] : undefined;
    }, 'owned blank Chrome app target');
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
    const browserWindow = await cdp.send('Browser.getWindowForTarget', { targetId: target.targetId });
    await cdp.send('Browser.setWindowBounds', { windowId: browserWindow.windowId,
      bounds: { left: 0, top: 0, width: options.width, height: options.height } });
    await cdp.send('Browser.setWindowBounds', { windowId: browserWindow.windowId, bounds: { windowState: 'fullscreen' } });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: options.launchUrl }, sessionId);
    await waitUntil(() => evaluate(`document.readyState === 'complete' && !new URL(location.href).searchParams.has('token')`), 'clean native page');
    windowId = await waitUntil(async () => {
      const { stdout } = await exec('xwininfo', ['-display', display, '-root', '-tree']);
      for (const candidate of candidateX11Windows(stdout)) {
        const { stdout: properties } = await exec('xprop', ['-display', display, '-id', candidate, '_NET_WM_PID']);
        if (properties.match(/=\s*(\d+)/)?.[1] === String(chrome.pid)) return Number(candidate);
      }
    }, 'owned Chrome X11 window');
    report.windowId = windowId;
    await save();
    return {
      display, windowId, output: options.output,
      inspect: () => evaluate(`(() => ({
        title: document.title, origin: location.origin, pathname: location.pathname, hash: location.hash,
        hasAuthQuery: new URL(location.href).searchParams.has('token'), readyState: document.readyState,
        bodyText: document.body.innerText.slice(0,16000),
        viewport: { width: innerWidth, height: innerHeight },
        robots: [...document.querySelectorAll('[data-clawspine-robot-id]')].map(e => ({
          robotId: e.getAttribute('data-clawspine-robot-id'), connected: e.getAttribute('data-clawspine-connected'),
          visible: e.getBoundingClientRect().width > 0 })),
        dashboards: [...document.querySelectorAll('[data-clawspine-dashboard]')].map(e => ({
          sessionId: e.getAttribute('data-session-id'), mode: e.getAttribute('data-clawspine-dashboard-mode'),
          visible: e.getBoundingClientRect().width > 0 })),
        cameras: [...document.querySelectorAll('img[data-clawspine-camera-image]')].map(e => ({
          kind: e.getAttribute('data-clawspine-camera-image'), cameraId: e.getAttribute('data-clawspine-camera-id'), complete: e.complete, naturalWidth: e.naturalWidth,
          naturalHeight: e.naturalHeight, visible: e.getBoundingClientRect().width > 0 })),
        buttons: [...document.querySelectorAll('button')].filter(e => e.getBoundingClientRect().width > 0).map(e => ({text: e.innerText?.trim().slice(0,80),
          ariaLabel: e.getAttribute('aria-label'), disabled: e.disabled})),
        editors: [...document.querySelectorAll('textarea,[contenteditable="true"]')].filter(e => e.getBoundingClientRect().width > 0)
          .map(e => ({tag:e.tagName, placeholder:e.getAttribute('placeholder')??e.getAttribute('data-placeholder'), disabled:!!e.disabled})),
        selects: [...document.querySelectorAll('select')].filter(e => e.getBoundingClientRect().width > 0)
          .map(e => ({label:e.getAttribute('aria-label'), value:e.value, options:[...e.options].map(o => ({value:o.value,label:o.text}))}))
      }))()`),
      /** Reload only this owned page; no Session fragment or hidden app-state access. */
      reload: async () => {
        await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
        await waitUntil(() => evaluate(`document.readyState === 'complete' && !new URL(location.href).searchParams.has('token')`), 'reloaded clean page');
      },
      /** Navigate within the chosen deployment origin, e.g. an already authenticated bare root. */
      openRoot: async () => {
        if (options.launchUrl === 'about:blank') throw new Error('Blank component probe has no DSH root');
        await cdp.send('Page.navigate', { url: new URL(options.launchUrl).origin + '/' }, sessionId);
        await waitUntil(() => evaluate(`document.readyState === 'complete' && !new URL(location.href).searchParams.has('token')`), 'bare native root');
      },
      /** Load only a separately owned local component fixture, never the user's DSH origin. */
      openComponentPreview: async (target) => {
        const url = validateComponentPreviewUrl(options.launchUrl, target);
        await cdp.send('Page.navigate', { url }, sessionId);
        await waitUntil(() => evaluate(`document.readyState === 'complete'`), 'owned component preview');
        report.componentPreviewOrigin = new URL(url).origin;
        await save();
      },
      screenshot: async (name = 'native-dsh.png') => {
        if (!/^[a-zA-Z0-9_-]+\.png$/.test(name)) throw new Error('Screenshot needs a simple PNG filename');
        const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
        const path = join(options.output, name);
        await writeFile(path, Buffer.from(data, 'base64'), { mode: 0o600 }); return path;
      },
      clickVisibleButton: (label, index) => evaluate(`(() => {
        const label = ${JSON.stringify(label)};
        const index = ${JSON.stringify(index ?? null)};
        const matches = [...document.querySelectorAll('button')].filter(e => e.getBoundingClientRect().width > 0
          && (e.innerText.trim() === label || e.getAttribute('aria-label') === label));
        if (index === null && matches.length !== 1 || index !== null && (!Number.isInteger(index) || index < 0 || index >= matches.length)) return { clicked: false, matches: matches.length };
        matches[index ?? 0].click(); return { clicked: true, matches: matches.length, index: index ?? 0 };
      })()`),
      selectVisibleOption: (label, value) => evaluate(`(() => {
        const matches = [...document.querySelectorAll('select')].filter(e => e.getBoundingClientRect().width > 0
          && e.getAttribute('aria-label') === ${JSON.stringify(label)});
        if (matches.length !== 1 || ![...matches[0].options].some(o => o.value === ${JSON.stringify(value)})) return { selected:false };
        matches[0].value = ${JSON.stringify(value)};
        matches[0].dispatchEvent(new Event('change', {bubbles:true}));
        return { selected:true, value:matches[0].value };
      })()`),
      startRecording: async ({ taskId, durationS = 2100, fps = 15 } = {}) => {
        if (recorder) throw new Error('This window already has a recording');
        if (!Number.isInteger(durationS) || durationS < 1 || durationS > 2100) throw new Error('Recording duration must be 1–2100 seconds (not a robot action budget)');
        recorder = spawn(process.execPath, [options.recorderPath ?? defaultRecorder, '--display', display,
          '--window-id', String(windowId), '--task-id', taskId, '--output', join(options.output, 'recording'),
          '--duration', String(durationS), '--fps', String(fps)], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        recorder.stderr.resume();
        recorderDone = new Promise((done) => { recorder.once('close', done); recorder.once('error', done); });
        const marker = await textReady(recorder, recorder.stdout, /CLAWSPINE_WINDOW_RECORDING_READY ([^\n]+)/, 'positive encoder frame');
        recorder.stdout.resume(); report.processes.recorder = recorder.pid; report.recordingReady = JSON.parse(marker);
        await save(); return report.recordingReady;
      },
      stopRecording, close,
    };
  } catch (error) {
    await close(); throw new Error(redactDshWebTokens(error.message));
  }
}
