/** Bounded component QA using recorded real sensor data; never sends body/LLM commands. */
import { createRequire } from 'node:module';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startNativeDshWindow } from '../../../scripts/dsh/native-window-recording.mjs';

const require = createRequire(import.meta.url);
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const source = resolve(process.argv[2] ?? '');
const output = resolve(process.argv[3] ?? '');
if (process.argv.length !== 4 || source === output) throw new Error('Usage: node preview-measured-depth.mjs PROBE_DIRECTORY NEW_OUTPUT_DIRECTORY');
const cloud = JSON.parse(await readFile(join(source, 'measured-pointcloud.json'), 'utf8'));
let observation;
try { observation = JSON.parse(await readFile(join(source, 'measured-observation.json'), 'utf8')); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  observation = JSON.parse(await readFile(join(source, 'output', 'ready.json'), 'utf8')).initial;
}
if (cloud.source !== 'measured-distance_to_image_plane' || !cloud.points?.length || !cloud.intrinsics || !cloud.cameraPose) {
  throw new Error('Actual measured depth calibration and projected cloud required; no synthetic fallback.');
}
const rawDepth = await readFile(join(source, 'measured-depth.f32'));
const rgb = await readFile(join(source, 'measured-rgb.png'));
const { encodeG1LiveImage } = await import('../../../playground/packages/platform-g1-dsh/dist/image-attachments.js');
const { depthVisualizationRange } = await import('../../../playground/packages/platform-g1-arena-dsh/dist/unified-image.js');
const depthRangeM = depthVisualizationRange({ kind: 'depth', width: cloud.intrinsics.width, height: cloud.intrinsics.height, encoding: '32FC1', bytes: rawDepth });
const depth = await encodeG1LiveImage('get_camera_depth', {
  width: cloud.intrinsics.width, height: cloud.intrinsics.height, encoding: '32FC1',
  timestamp_ms: cloud.capturedAtMs, step: cloud.intrinsics.width * 4, is_bigendian: 0,
  raw_data_base64: rawDepth.toString('base64'), near_m: depthRangeM.near, far_m: depthRangeM.far,
}, AbortSignal.timeout(15_000));
const points = Buffer.alloc(cloud.points.length * 15);
cloud.points.forEach((point, index) => point.forEach((value, axis) => points.writeFloatLE(value, index * 12 + axis * 4)));
cloud.colors.forEach((color, index) => color.forEach((value, axis) => { points[cloud.points.length * 12 + index * 3 + axis] = value; }));
const pose = observation.pose;
const sample = {
  robotId: observation.robotId ?? 'g1-sim', revision: 1, capturedAtMs: cloud.capturedAtMs,
  observedAtMs: cloud.capturedAtMs, synchronized: true,
  media: ['rgb', 'depth'].map((kind) => ({ kind, url: `/${kind}.png`, mediaType: 'image/png',
    capturedAtMs: cloud.capturedAtMs, sequence: cloud.sequence, simTimeS: cloud.simTimeS,
    width: cloud.intrinsics.width, height: cloud.intrinsics.height, cameraId: 'robot_head_cam', ...(kind === 'depth' ? { depthRangeM } : {}) })),
  joints: Object.entries(observation.joints ?? {}).map(([name, joint]) => ({ name, ...joint })), pose: { frame: pose.frame, ...pose.position,
    qx: pose.orientation.x, qy: pose.orientation.y, qz: pose.orientation.z, qw: pose.orientation.w },
  rosTopics: [], resourceLocks: [], agents: [], invocationHistory: [], spatialAnchors: [],
  pointCloud: { url: '/cloud.bin', mediaType: 'application/vnd.clawspine.pointcloud', pointCount: cloud.points.length,
    hasColor: true, frame: 'world', capturedAtMs: cloud.capturedAtMs, stride: cloud.stride, intrinsics: cloud.intrinsics, cameraPose: cloud.cameraPose },
  availability: { media: true, joints: true, pose: true, rosTopics: false, blackboard: false,
    resourceLocks: false, safety: false, agents: false, invocations: false, model: false, pointCloud: true, spatialAnchors: false },
};
const { build } = require('esbuild');
const bundle = await build({ absWorkingDir: packageDir, bundle: true, write: false, platform: 'browser', format: 'iife',
  stdin: { resolveDir: packageDir, loader: 'ts', contents: `
    import { createElement as h } from 'react';
    import { createRoot } from 'react-dom/client';
    import { renderRobotDashboard } from './src/client/dashboard.ts';
    const snapshot = ${JSON.stringify(sample)};
    createRoot(document.getElementById('root')).render(h('div', null,
      h('h2', null, 'Measured Isaac depth · ClawSpine component QA'),
      h('p', null, 'Recorded real sensor sample. Repository Dashboard / Robot3DTile components. Not a native DSH end-to-end test; no robot actions.'),
      renderRobotDashboard(snapshot, { nativeSession: true, arenaCameras: false, showDepth: true })));
  ` } });
const assets = new Map([
  ['/', ['text/html', Buffer.from('<!doctype html><meta charset="utf-8"><title>Measured Isaac depth component QA</title><style>body{font:14px system-ui;background:#f5f7fb;color:#162331;margin:25px}p{color:#57677c;max-width:1000px}</style><div id="root"></div><script src="/app.js"></script>')]],
  ['/app.js', ['application/javascript', bundle.outputFiles[0].contents]],
  ['/rgb.png', ['image/png', rgb]], ['/depth.png', ['image/png', depth.data]],
  ['/cloud.bin', ['application/vnd.clawspine.pointcloud', points]],
]);
const server = createServer((req, res) => {
  const asset = assets.get(req.url);
  if (!asset) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': asset[0], 'Cache-Control': 'no-store' }); res.end(asset[1]);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
await mkdir(output, { mode: 0o700 });
let window;
try {
  window = await startNativeDshWindow({ launchUrl: 'about:blank', softwareWebGL: true, output: join(output, 'window'), width: 1440, height: 1100 });
  await window.openComponentPreview(`http://127.0.0.1:${server.address().port}/`);
  let inspection;
  const end = Date.now() + 15_000;
  do {
    inspection = await window.inspect();
    if (inspection.bodyText.includes(`${cloud.points.length.toLocaleString('en-US')} points`)
      && inspection.cameras.some((camera) => camera.kind === 'depth' && camera.complete && camera.naturalWidth > 0)) break;
    await new Promise((done) => setTimeout(done, 250));
  } while (Date.now() < end);
  const screenshot = await window.screenshot('measured-depth-pointcloud.png');
  const result = { source, scope: 'recorded-real-sensor-component-qa-not-full-native-dsh', pointCount: cloud.points.length, depthRangeM,
    uploadedPoints: inspection.bodyText.includes(`${cloud.points.length.toLocaleString('en-US')} points`),
    depthVisible: inspection.cameras.some((camera) => camera.kind === 'depth' && camera.complete && camera.naturalWidth > 0 && camera.visible),
    screenshot, inspection, robotActions: 0, modelQueries: 0 };
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  if (!result.uploadedPoints || !result.depthVisible) process.exitCode = 1;
} finally {
  await window?.close();
  await new Promise((done) => server.close(done));
}
