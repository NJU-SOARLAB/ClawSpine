import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mountBodyPlugin } from '../../../packages/dsh-runtime/dist/body-plugin.js';
import { createPiperBodyClient } from './body-client.mjs';
import { attachDashboard } from './dashboard.mjs';

export const name = 'clawspine-platform-piper';
export const inject = ['clawspineRobot', 'tools', 'attachments'];

const execute = promisify(execFile);
const camera = fileURLToPath(new URL('./camera.py', import.meta.url));

/**
 * ClawSpine v2 PiPER plugin:
 * Supervises one persistent 100 Hz Body Daemon (daemon.py) and delegates the entire
 * model-visible tool surface and DSH native EventBridge to the universal `mountBodyPlugin`.
 */
export async function apply(ctx, {
  channel,
  arms = { arm1: channel },
  serial,
  python = 'python3',
  sessionId,
  modelDir,
  measuredMounts,
  estimatedBaseSpacingM = 0.63,
  mock = false,
}) {
  if (!channel || !serial) throw new Error('Select a PiPER CAN channel and a RealSense serial');
  const robot = ctx.clawspineRobot;
  await robot.ready;
  const expectedId = `piper-${channel.replace(/:/g, '-')}`;
  if (robot.config.environment !== 'real' || robot.config.robotId !== expectedId) {
    throw new Error('PiPER hardware binding mismatch');
  }

  const ids = Object.keys(arms);
  if (!ids.length || new Set(Object.values(arms)).size !== ids.length || !Object.values(arms).includes(channel)
      || ids.some(id => !/^[a-z][a-z0-9_-]*$/.test(id) || typeof arms[id] !== 'string' || !arms[id])) {
    throw new Error('Invalid PiPER arm bindings');
  }

  const urdfPath = modelDir ? join(modelDir, 'piper.urdf') : '';
  const client = await createPiperBodyClient({
    python,
    robotId: robot.config.robotId,
    arms,
    serial,
    urdfPath,
    spacingM: estimatedBaseSpacingM,
    workspace: robot.config.workspace,
    mock,
  });

  const mounted = await mountBodyPlugin({ ctx, robot, client });
  ctx.effect(() => () => mounted.dispose(), 'PiPER v2 persistent Body Daemon and EventBridge');

  // Feed Robot Dashboard directly from the daemon's cached state (zero USB-CAN contention!).
  let capturing;
  const irFrame = () => capturing ??= execute(python, [camera], {
    env: { ...process.env, REALSENSE_SERIAL: serial }, encoding: 'buffer', maxBuffer: 4 << 20, timeout: 25000,
  }).then(({ stdout }) => stdout).finally(() => { capturing = undefined; });

  const cameraFrames = async (fallback = true) => {
    const path = join(homedir(), '.local/share/clawspine/piper/realsense', serial, 'frames.json');
    try {
      const pair = JSON.parse(await readFile(path, 'utf8'));
      const age = Date.now() - pair.capturedAtMs;
      if (pair.serial === serial && age >= 0 && age < 4000 && pair.views.rgb) {
        return Object.entries(pair.views).map(([stream, { data, ...meta }]) => ({
          ...meta,
          stream,
          cameraId: `RealSense D435 ${stream.toUpperCase()}`,
          bytes: Buffer.from(data, 'base64'),
          capturedAtMs: pair.capturedAtMs,
        }));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!fallback) return [];
    return [{ stream: 'ir', mediaType: 'image/jpeg', cameraId: 'RealSense D435 IR', bytes: await irFrame(), capturedAtMs: Date.now() }];
  };

  const dashboardStates = async () => {
    const st = await client.state();
    const armsDigest = st?.digest?.arms ?? {};
    return Object.fromEntries(
      Object.entries(armsDigest).map(([armId, a]) => [
        armId,
        {
          jointsDeg: a.jointsDeg,
          enabled: Array(6).fill(Boolean(a.enabled)),
          controlMode: a.controlMode,
          fault: a.fault,
          armStatus: a.armStatus,
        },
      ]),
    );
  };

  if (sessionId) {
    attachDashboard(ctx, robot, {
      state: dashboardStates,
      image: cameraFrames,
      busy: () => false, // daemon caches live state at 100 Hz; dashboard reads never contend with motion!
      sessionId,
      modelDir,
      measuredMounts,
      estimatedBaseSpacingM,
    });
  }
}
