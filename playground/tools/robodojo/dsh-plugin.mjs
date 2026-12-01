/** Native DSH platform adapter for the official RoboDojo dual ARX X5 body.
 * No model loop, task solver, evaluator access, scene mutation or motion replay.
 */
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export const name = 'clawspine-robodojo-platform';
export const inject = ['clawspineRobot', 'tools', 'attachments'];
export const ROBOT_GUIDANCE = [
  'Embodiment: official RoboDojo dual_x5, two fixed ARX X5 arms with six arm joints and one normalized gripper command per arm. This environment has no G1 humanoid, navigation base, or whole-body controller.',
  'Read read_health_metrics for actual backend capabilities and read_joint_state for measured joint and world end-effector state. read_camera returns actual cam_head, cam_left_wrist or cam_right_wrist images as native image attachments; omit camera to see all three. No hidden scene object poses, evaluator predicates, reference trajectories or reward are available through these tools.',
  'execute_joint_trajectory takes actions containing left_arm_joint_state[6], left_ee_joint_state[1], right_arm_joint_state[6], right_ee_joint_state[1]. Joint angles are radians. Grippers use the upstream normalized command: 0 closed, 1 open. Each action invokes one official control step; inspect controlFrequencyHz for timing and maxChunkSize before composing chunks. Read the current measured state before choosing targets; the backend owns execution timing.',
  'When capabilities.actionModes includes ee, execute_end_effector_trajectory uses the native robot motion planner with actions containing left_ee_pose[7], right_ee_pose[7] and both normalized gripper fields. Pose order is world [x,y,z,qw,qx,qy,qz], metres and a unit quaternion. This invokes the robot controller, never environment object pose writes. A planner/action completion receipt is not proof of task success; inspect current cameras and state.',
  'Use idle_robot to cancel current work and await measured drain without latching stop. Native emergency_stop and the human Stop button latch admission and drain the body. recover_robot revalidates the stopped backend without resetting the world or replaying old commands. An episode reset requires a new outer benchmark attempt. Honor disabled sensor channels in human Plugin Settings.',
].join('\n\n');

const EMPTY = { type: 'object', properties: {}, additionalProperties: false };
const vector = length => ({ type: 'array', items: { type: 'number' }, minItems: length, maxItems: length });
export function trajectorySchema(mode) {
  const properties = { left_ee_joint_state: vector(1), right_ee_joint_state: vector(1),
    ...(mode === 'joint' ? { left_arm_joint_state: vector(6), right_arm_joint_state: vector(6) }
      : { left_ee_pose: vector(7), right_ee_pose: vector(7) }) };
  return { type: 'object', properties: { actions: { type: 'array', minItems: 1,
    items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } } },
  required: ['actions'], additionalProperties: false };
}
export function validateActions(args, mode, maxChunkSize) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'actions')
    || !Array.isArray(args.actions) || !args.actions.length) throw new TypeError('actions must be a nonempty array');
  if (Number.isSafeInteger(maxChunkSize) && args.actions.length > maxChunkSize) throw new RangeError(`actions exceeds backend maxChunkSize=${maxChunkSize}`);
  const fields = mode === 'joint' ? { left_arm_joint_state: 6, right_arm_joint_state: 6, left_ee_joint_state: 1, right_ee_joint_state: 1 }
    : { left_ee_pose: 7, right_ee_pose: 7, left_ee_joint_state: 1, right_ee_joint_state: 1 };
  for (const action of args.actions) {
    if (!action || typeof action !== 'object' || Array.isArray(action) || Object.keys(action).length !== 4
      || Object.keys(action).some(key => !Object.hasOwn(fields, key))) throw new TypeError(`Invalid ${mode} action fields`);
    for (const [key, length] of Object.entries(fields)) {
      if (!Array.isArray(action[key]) || action[key].length !== length || !action[key].every(Number.isFinite)) throw new TypeError(`${key} requires ${length} finite numbers`);
      if (key.endsWith('_ee_joint_state') && (action[key][0] < 0 || action[key][0] > 1)) throw new RangeError(`${key} must use normalized [0,1]`);
    }
  }
  return structuredClone(args.actions);
}

/** Never retries actuation; a transport error is an uncertain execution that must drain. */
export class RoboDojoClient {
  constructor(baseURL, tokenFile, { fetchImpl = fetch, requestTimeoutMs = 180000 } = {}) {
    const url = new URL(baseURL);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('ROBODY_REQUIRES_LOOPBACK_HTTP');
    this.baseURL = url.origin; this.tokenFile = tokenFile; this.fetch = fetchImpl; this.requestTimeoutMs = requestTimeoutMs;
  }
  async request(path, body, signal, timeoutMs = this.requestTimeoutMs) {
    if (!['/health', '/state', '/observation', '/action', '/cancel', '/stop', '/resume'].includes(path)) throw new Error('ROBODY_UNKNOWN_PUBLIC_ENDPOINT');
    signal?.throwIfAborted();
    const token = (await readFile(this.tokenFile, 'utf8')).trim();
    if (!token || /\s/.test(token)) throw new Error('ROBODY_INVALID_ACTOR_CREDENTIAL');
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    const response = await this.fetch(this.baseURL + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.any(signals), redirect: 'error' });
    const value = await response.json();
    if (!response.ok) throw new Error(`ROBODY_HTTP_${response.status}:${String(value.error ?? value.message ?? 'request failed')}`);
    return value;
  }
}

/** Small structural telemetry port consumed by the existing native Robot View. */
export class RoboDojoTelemetry {
  constructor(robotId) { this.robotId = robotId; this.listeners = new Set(); this.revision = 0; }
  getSnapshot = robotId => robotId === this.robotId ? this.snapshot : undefined;
  listRobotIds = () => this.snapshot ? [this.robotId] : [];
  subscribe = listener => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  update(state, synchronized, capturedAtMs = Date.now()) {
    this.snapshot = Object.freeze({ robotId: this.robotId, revision: ++this.revision, state: structuredClone(state),
      synchronized, capturedAtMs, observedAtMs: Date.now() });
    for (const listener of this.listeners) { try { listener(this.snapshot); } catch { /* observers cannot break control */ } }
  }
  close() { this.listeners.clear(); }
}

export function decodeCamera(image) {
  if (!image || image.mimeType !== 'image/png' || typeof image.camera !== 'string'
    || typeof image.data !== 'string' || image.data.length > 24 * 1024 * 1024
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) throw new Error('ROBODY_INVALID_CAMERA');
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('ROBODY_INVALID_PNG');
  return { bytes, camera: image.camera, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20),
    ...(Number.isFinite(image.capturedAtMs) ? { capturedAtMs: image.capturedAtMs } : {}) };
}

export class RoboDojoPlatform {
  constructor(ctx, config, client) {
    this.ctx = ctx; this.config = { robotId: 'dual-x5-dojo', pollIntervalMs: 1000, ...config };
    if (!Number.isFinite(this.config.pollIntervalMs) || this.config.pollIntervalMs < 100) throw new Error('Invalid pollIntervalMs');
    this.robot = ctx.clawspineRobot;
    this.client = client ?? new RoboDojoClient(config.baseURL, config.tokenFile, config);
    this.telemetry = new RoboDojoTelemetry(this.config.robotId);
    this.controller = new AbortController(); this.media = new Map(); this.history = []; this.disposed = false;
  }
  async start() {
    await this.robot.ready;
    if (this.robot.config.robotId !== this.config.robotId) throw new Error('ROBODY_ROBOT_BINDING_MISMATCH');
    this.health = await this.client.request('/health', undefined, this.controller.signal);
    if (this.health.embodiment !== 'dual_x5') throw new Error('ROBODY_EMBODIMENT_MISMATCH');
    this.ctx.provide('clawspineTelemetry', this.telemetry);
    for (const definition of this.definitions()) this.ctx.tools.register(definition);
    this.ctx.effect(() => this.robot.registerStop(reason => this.stop(reason)), 'native human stop drains the official RoboDojo body');
    this.ctx.effect(() => this.robot.registerRecovery(request => this.recover(request)), 'native recovery preserves world and action history');
    this.ctx.effect(() => this.robot.onSettingsChange(() => {
      for (const value of this.media.values()) this.provider?.revoke(value.url);
      this.media.clear(); this.publish();
    }), 'sensor revocation retracts live media');
    this.ctx.inject(['clawspineMedia'], ctx => {
      const provider = ctx.get('clawspineMedia').registerProvider(`robodojo:${this.config.robotId}`);
      this.provider = provider;
      return () => { if (this.provider === provider) this.provider = undefined; provider.dispose(); };
    });
    await this.poll();
    this.timer = setInterval(() => { void this.poll(); }, this.config.pollIntervalMs); this.timer.unref();
  }
  definitions() {
    const descriptors = [
      ['read_camera', 'Read actual robot RGB cameras as native image attachments. camera defaults to all; the available camera IDs come from read_health_metrics.',
        { type: 'object', properties: { camera: { type: 'string', minLength: 1 } }, additionalProperties: false }],
      ['read_joint_state', 'Read measured official dual-arm joint/gripper states and world end-effector poses; no object or evaluator state.', EMPTY],
      ['read_health_metrics', 'Read actual backend readiness, stop/drain state, execution counters, and controller capabilities. Never a benchmark score.', EMPTY],
      ['execute_joint_trajectory', 'Execute a bounded chunk of robot joint control steps. Each step requires both six-radian arm vectors and both normalized [0,1] grippers. Read actual maxChunkSize/controlFrequencyHz. Receipt reports measured execution and release, not semantic task success.', trajectorySchema('joint')],
      ['execute_end_effector_trajectory', 'Execute native robot planner targets when actionModes includes ee. Each step requires both world poses [x,y,z,qw,qx,qy,qz] and normalized gripper fields. No object pose writes. A control step may continue an earlier planner trajectory; observe actual motion.', trajectorySchema('ee')],
      ['idle_robot', 'Cancel active robot work and await measured drain, without latching stop or changing the world. Failed drain retains ownership and blocks new motion.', EMPTY],
    ];
    return descriptors.map(([name, description, parameters]) => ({ name, description, parameters,
      timeoutMs: name.startsWith('execute_') || name === 'idle_robot' ? 240000 : 30000,
      isConcurrencySafe: () => name.startsWith('read_') || name === 'idle_robot',
      output: { schema: { type: 'object', properties: { canonical: {}, images: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['canonical'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.canonical) }, ...(value.images ?? []).map(attachment => ({ type: 'image', attachment }))] },
      execute: (args, exec) => this.call(name, args, exec),
    }));
  }
  async call(name, args, exec) {
    this.robot.requireCaller(exec);
    if (name === 'read_camera') {
      if (!this.robot.getSettings().observations.rgb) throw new Error('ROBOT_OBSERVATION_DISABLED:rgb');
      const observation = await this.client.request('/observation', undefined, exec.signal, 30000);
      const selected = (observation.images ?? []).filter(image => !args.camera || image.camera === args.camera);
      if (!selected.length) throw new Error(`ROBODY_CAMERA_UNAVAILABLE:${args.camera ?? 'all'}`);
      const images = [], cameras = [];
      for (const image of selected) {
        exec.signal.throwIfAborted();
        const frame = decodeCamera(image);
        images.push(await this.ctx.attachments.saveImage({ data: frame.bytes, mediaType: 'image/png', name: `robodojo-${frame.camera}-${image.capturedAtMs ?? Date.now()}.png` }));
        const { bytes, ...metadata } = frame; cameras.push(metadata);
      }
      exec.signal.throwIfAborted();
      if (!this.robot.getSettings().observations.rgb) throw new Error('ROBOT_OBSERVATION_DISABLED:rgb');
      this.acceptObservation(observation);
      return { canonical: { embodiment: observation.embodiment, cameras, execution: observation.execution }, images };
    }
    if (name === 'read_joint_state') {
      if (!this.robot.getSettings().observations.joints) throw new Error('ROBOT_OBSERVATION_DISABLED:joints');
      const state = await this.client.request('/state', undefined, exec.signal, 30000);
      if (!this.robot.getSettings().observations.joints) throw new Error('ROBOT_OBSERVATION_DISABLED:joints');
      return { canonical: state };
    }
    if (name === 'read_health_metrics') {
      this.health = await this.client.request('/health', undefined, exec.signal, 30000); this.publish();
      return { canonical: this.health };
    }
    if (name === 'idle_robot') return { canonical: await this.cancelActive('Native agent requested idle') };
    const mode = name === 'execute_joint_trajectory' ? 'joint' : 'ee';
    const actions = validateActions(args, mode, this.health?.capabilities?.maxChunkSize);
    if (!this.health?.capabilities?.actionModes?.includes(mode)) throw new Error(`ROBODY_ACTION_MODE_UNAVAILABLE:${mode}`);
    // Reuse native authority and newer-stop-wins behavior before acquiring the body.
    this.robot.invocation(exec, name, args, this.client.requestTimeoutMs ?? 180000);
    if (this.active) throw new Error('ROBODY_RESOURCE_NOT_RELEASED');
    const active = { commandId: `dsh:${randomUUID()}`, nativeToolCallId: String(exec.callId), toolName: name,
      sourceAgentId: String(exec.agent.id), runId: String(exec.rootCallId), status: 'running', startedAtMs: Date.now() };
    this.active = active; this.publish();
    let cancellation;
    const cancel = () => { cancellation ??= this.cancelActive('Native tool cancelled'); cancellation.catch(() => undefined); };
    exec.signal.addEventListener('abort', cancel, { once: true });
    try {
      exec.signal.throwIfAborted();
      const result = await this.client.request('/action', { requestId: active.commandId, actions }, exec.signal);
      if (result.requestId !== active.commandId || result.resourceReleased !== true) throw new Error('ROBODY_RELEASE_UNCONFIRMED');
      this.finish(active, result.status, result); return { canonical: result };
    } catch (error) {
      cancel();
      try { await cancellation; }
      catch (drainError) { throw new Error(`${error.message}; ROBODY_DRAIN_UNCONFIRMED:${drainError.message}`); }
      throw error;
    } finally { exec.signal.removeEventListener('abort', cancel); }
  }
  finish(active, status, receipt) {
    if (this.active !== active) return;
    this.history.push({ ...active, status, completedAtMs: Date.now() }); this.history = this.history.slice(-100);
    this.lastReceipt = receipt; this.active = undefined; this.publish();
  }
  async cancelActive(reason) {
    const active = this.active;
    if (!active) return { drained: true, resourceReleased: true, activeRequestId: null };
    const receipt = await this.client.request('/cancel', { requestId: active.commandId, reason });
    if (receipt.requestId !== active.commandId || receipt.resourceReleased !== true) throw new Error('ROBODY_DRAIN_UNCONFIRMED');
    this.finish(active, receipt.status ?? 'cancelled', receipt); return receipt;
  }
  async stop(reason) {
    const receipt = await this.client.request('/stop', { reason });
    if (receipt.resourceReleased !== true || receipt.drained !== true || receipt.stopped !== true) throw new Error('ROBODY_STOP_UNCONFIRMED');
    if (this.active) this.finish(this.active, 'cancelled', receipt);
    this.health = { ...this.health, stopped: true }; this.publish(); return receipt;
  }
  async recover({ reason, restart }) {
    if (restart) throw new Error('ROBODY_RESTART_REQUIRES_NEW_BENCHMARK_ATTEMPT');
    await this.cancelActive(reason);
    const receipt = await this.client.request('/resume', { reason });
    if (receipt.resourceReleased !== true || receipt.stopped !== false) throw new Error('ROBODY_RESUME_UNCONFIRMED');
    this.health = await this.client.request('/health');
    if (this.health.ready !== true || this.health.stopped) throw new Error('ROBODY_RECOVERY_HEALTH_INVALID');
    this.publish(); return { ...receipt, sceneReset: false, automaticMotionReplay: false };
  }
  acceptObservation(observation) {
    if (observation.embodiment !== 'dual_x5') throw new Error('ROBODY_EMBODIMENT_MISMATCH');
    this.observation = observation; this.lastObservedAtMs = Date.now(); this.lastError = undefined;
    if (this.provider && this.robot.getSettings().observations.rgb) for (const image of observation.images ?? []) {
      const frame = decodeCamera(image), previous = this.media.get(frame.camera);
      const published = this.provider.publish({ robotId: this.config.robotId, kind: 'rgb', mediaType: 'image/png', data: frame.bytes, ttlMs: 15000 });
      this.media.set(frame.camera, { ...published, kind: 'rgb', cameraId: frame.camera,
        capturedAtMs: frame.capturedAtMs, width: frame.width, height: frame.height });
      if (previous) this.provider.revoke(previous.url);
    }
    this.publish();
  }
  async poll() {
    if (this.polling || this.disposed) return;
    this.polling = true;
    try {
      this.health = await this.client.request('/health', undefined, this.controller.signal, 15000);
      this.acceptObservation(await this.client.request('/observation', undefined, this.controller.signal, 15000));
    } catch (error) { if (!this.disposed) { this.lastError = error.message; this.publish(); } }
    finally { this.polling = false; }
  }
  publish() {
    const settings = this.robot.getSettings(), joints = {};
    if (settings.observations.joints) for (const [key, values] of Object.entries(this.observation?.state ?? {})) {
      if (key.endsWith('_joint_state') && Array.isArray(values)) values.forEach((position, index) => { if (Number.isFinite(position)) joints[`${key}:${index}`] = position; });
    }
    const synchronized = !this.lastError && !!this.observation && Date.now() - this.lastObservedAtMs < Math.max(5000, this.config.pollIntervalMs * 3);
    this.telemetry.update({ embodiment: 'dual_x5', environment: 'simulation', joints,
      media: settings.observations.rgb ? [...this.media.values()] : [],
      safety: { state: this.robot.stoppedReason || this.health?.stopped ? 'ESTOP_LATCHED' : synchronized ? 'ACTIVE' : 'BOOTING',
        reason: this.robot.stoppedReason ?? this.lastError ?? 'Official RoboDojo robot execution transport' },
      resourceLocks: this.active ? [{ resource: 'dual-arm-body', holderCommandId: this.active.commandId, acquiredAtMs: this.active.startedAtMs, preemptible: true }] : [],
      activeInvocations: this.active ? [this.active] : [], invocations: { ...(this.active ? { current: this.active } : {}), history: this.history },
      execution: this.observation?.execution ?? {}, capabilities: this.health?.capabilities ?? {},
    }, synchronized, this.observation?.capturedAtMs ?? this.lastObservedAtMs ?? Date.now());
  }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true; clearInterval(this.timer); this.controller.abort();
    try { await this.stop('Native RoboDojo platform disposed'); }
    finally { this.telemetry.close(); this.provider?.dispose(); }
  }
}

export function apply(ctx, config) {
  const platform = new RoboDojoPlatform(ctx, config);
  ctx.effect(async () => {
    try { await platform.start(); }
    catch (error) { await platform.dispose().catch(() => undefined); throw error; }
    return () => platform.dispose();
  }, 'native RoboDojo dual-arm platform');
}
