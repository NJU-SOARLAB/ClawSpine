/** Native DSH evidence-memory adapter. It has no navigation or evaluator loop. */
import { spawn } from 'node:child_process';
import { readFile, realpath, mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

export const name = 'clawspine-navigation-memory';
export const inject = ['tools', 'attachments'];

export class MemorySidecarClient {
  constructor(config, { spawnImpl = spawn } = {}) {
    this.config = config;
    this.spawn = spawnImpl;
    this.sequence = 0;
    this.queue = Promise.resolve();
    this.pending = new Map();
    this.closed = false;
  }
  start() {
    if (this.child) throw new Error('MEMORY_PROCESS_ALREADY_STARTED');
    this.child = this.spawn(this.config.python ?? 'python3', [this.config.sidecarPath, '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...this.config.env },
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); }
      catch { this.terminate(new Error('MEMORY_INVALID_STDOUT')); return; }
      const waiting = this.pending.get(response.id);
      if (!waiting) return;
      this.pending.delete(response.id);
      if (response.ok) waiting.resolve(response.result);
      else waiting.reject(new Error(`MEMORY_${response.error?.type ?? 'ERROR'}: ${response.error?.message ?? 'sidecar failure'}`));
    });
    // Do not forward raw dependency stdout/stderr into model context or dashboard logs.
    this.child.stderr.on('data', () => {});
    this.exit = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.closed = true;
        clearTimeout(this.killTimer);
        this.rejectPending(new Error(`MEMORY_PROCESS_EXIT: ${code ?? signal}`));
        resolve({ code, signal });
      });
      this.child.once('error', error => {
        this.closed = true;
        this.rejectPending(new Error(`MEMORY_PROCESS_ERROR: ${error.code ?? 'spawn failure'}`));
        resolve({ error: error.code });
      });
    });
  }
  rejectPending(error) {
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
  }
  terminate(error = new Error('MEMORY_TERMINATED')) {
    this.closed = true;
    this.rejectPending(error);
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      this.killTimer ??= setTimeout(() => this.child.kill('SIGKILL'), 2000);
      this.killTimer.unref();
    }
  }
  request(method, params = {}, { signal, timeoutMs } = {}) {
    const duration = timeoutMs ?? this.config.requestTimeoutMs ?? 120000;
    const end = Date.now() + duration;
    const work = async () => {
      signal?.throwIfAborted();
      if (this.closed || !this.child) throw new Error('MEMORY_PROCESS_UNAVAILABLE');
      if (Date.now() >= end) throw new Error('MEMORY_QUEUE_DEADLINE');
      const id = `memory-${++this.sequence}`;
      const abort = () => this.terminate(new Error('MEMORY_REQUEST_CANCELLED; body stop is independent'));
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(() => this.terminate(new Error('MEMORY_REQUEST_TIMEOUT; body stop is independent')), end - Date.now());
      timer.unref();
      try {
        return await new Promise((resolve, reject) => {
          this.pending.set(id, { resolve, reject });
          this.child.stdin.write(JSON.stringify({ id, method, params, timeout_seconds: Math.max(.01, (end - Date.now()) / 1000) }) + '\n', error => {
            if (error) this.terminate(new Error('MEMORY_STDIN_FAILED'));
          });
        });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    };
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
  async close() {
    if (!this.closed && this.child) {
      try { await this.request('close', {}, { timeoutMs: 3000 }); }
      finally { this.terminate(); }
    }
    if (this.exit) await this.exit;
  }
}

export class NavigationMemory {
  constructor(ctx, config, client) {
    this.ctx = ctx;
    this.config = config;
    this.client = client ?? new MemorySidecarClient(config);
    this.instanceModel = config.instance_model;
    this.dirty = false;
    this.ingestQueue = Promise.resolve();
    this.ingested = new Map();
    this.lastIngestSequence = -1;
    if (!['qwen3.8-flash', 'deepseek-v4.1-flash'].includes(this.instanceModel)) throw new Error('MEMORY_INSTANCE_MODEL_REQUIRED');
    if (!config.state_dir || !config.instance_id || !config.episode_id || !config.sidecarPath) throw new Error('MEMORY_INSTANCE_CONFIG_REQUIRED');
  }
  async start() {
    this.client.start();
    const init = await this.client.request('init', {
      instance_id: this.config.instance_id, episode_id: this.config.episode_id,
      instance_model: this.instanceModel, state_dir: this.config.state_dir,
      dataset_id: this.config.dataset_id ?? 'navigation', split: this.config.split ?? 'dev',
      enable_thinking: this.config.enable_thinking ?? false,
      max_observations: this.config.max_observations ?? 1024,
    });
    if (init.identity.instance_model !== this.instanceModel) throw new Error('MEMORY_INSTANCE_MODEL_MISMATCH');
    this.root = await realpath(this.config.state_dir);
    this.ctx.provide('clawspineNavigationMemory', this);
    for (const tool of init.tools) this.ctx.tools.register(this.definition(tool));
    return init;
  }
  async observe(metadata, options = {}) {
    // Only the observation adapter calls this service. It is deliberately not a model tool.
    const result = await this.client.request('observe', metadata, options);
    this.dirty = result.pending_observations > 0;
    return result;
  }
  ingestHabitatObservation(observation, options = {}) {
    const work = this.ingestQueue.then(() => this.ingestHabitatFrame(observation, options));
    this.ingestQueue = work.catch(() => undefined);
    return work;
  }
  async ingestHabitatFrame(observation, options) {
    options.signal?.throwIfAborted();
    if (!this.root) throw new Error('MEMORY_NOT_INITIALIZED');
    const { unit_id: unitId, observation_sequence: sequence, pose, frames, intrinsics, depth_intrinsics: depthIntrinsics,
      timestamp_seconds: timestamp } = observation;
    if (typeof unitId !== 'string' || !Number.isInteger(sequence) || sequence < 0 || !Number.isFinite(timestamp)) throw new Error('MEMORY_OBSERVATION_IDENTITY_INVALID');
    this.habitatUnitId ??= this.config.habitat_unit_id ?? unitId;
    if (unitId !== this.habitatUnitId) throw new Error('MEMORY_EPISODE_MISMATCH');
    const fingerprint = createHash('sha256').update(JSON.stringify([unitId, sequence, timestamp, pose, intrinsics, depthIntrinsics, frames])).digest('hex');
    const prior = this.ingested.get(sequence);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error('MEMORY_OBSERVATION_CONFLICT');
      return { ...prior.receipt, duplicate: true };
    }
    if (sequence <= this.lastIngestSequence) throw new Error('MEMORY_OBSERVATION_OUT_OF_ORDER');
    if (!pose || pose.source !== 'estimated_rgbd_orb_pnp_v1' || pose.camera_convention !== 'optical') throw new Error('MEMORY_UNADMITTED_HABITAT_POSE_SOURCE');
    const observationId = `${unitId}:${sequence}`;
    const receipt = { observation_id: observationId, observation_sequence: sequence, pose_source: pose.source,
      tracking_status: pose.tracking_status, admitted: false };
    await mkdir(path.join(this.root, 'ingest'), { recursive: true, mode: 0o700 });
    if (pose.camera_to_world === null && pose.tracking_status === 'lost') {
      receipt.reason = 'rgbd_tracking_lost_no_pose_fabricated';
      this.currentPosition = undefined;
    } else {
      if (!['initialized', 'tracked'].includes(pose.tracking_status) || !Array.isArray(pose.camera_to_world)) throw new Error('MEMORY_POSE_STATUS_INVALID');
      if (observation.rgb_depth_registered !== true) throw new Error('MEMORY_RGB_DEPTH_REGISTRATION_REQUIRED');
      if (!frames?.rgb || !frames?.depth || !Array.isArray(intrinsics)) throw new Error('MEMORY_CALIBRATED_RGBD_REQUIRED');
      const files = {};
      for (const sensor of ['rgb', 'depth']) {
        const frame = frames[sensor];
        if (frame.media_type !== 'image/png' || typeof frame.data_base64 !== 'string'
            || frame.data_base64.length > 16 * 1024 * 1024) throw new Error('MEMORY_FRAME_INVALID');
        if (sensor === 'depth' && (frame.encoding !== 'depth_mm_u16' || frame.meters_per_unit !== .001)) throw new Error('MEMORY_DEPTH_CALIBRATION_INVALID');
        const bytes = Buffer.from(frame.data_base64, 'base64');
        if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('MEMORY_FRAME_NOT_PNG');
        files[sensor] = path.join(this.root, 'ingest', `${sequence}-${sensor}.png`);
        await writeFile(files[sensor], bytes, { flag: 'wx', mode: 0o600 });
      }
      const state = await this.observe({ rgb_path: files.rgb, depth_path: files.depth,
        camera_to_world: pose.camera_to_world, intrinsics, depth_intrinsics: depthIntrinsics,
        timestamp_seconds: timestamp, observation_id: observationId, camera_convention: 'optical',
        depth_unit: 'millimeters', rgb_depth_registered: true, pose_source: pose.source,
        pose_quality: { tracking_status: pose.tracking_status, uncertainty: pose.uncertainty, quality: pose.quality } }, options);
      receipt.admitted = true;
      receipt.pending_observations = state.pending_observations;
      this.currentPosition = pose.camera_to_world.slice(0, 3).map(row => row[3]);
    }
    await appendFile(path.join(this.root, 'observation_ingest.jsonl'), JSON.stringify(receipt) + '\n', { mode: 0o600 });
    this.lastIngestSequence = sequence;
    this.ingested.set(sequence, { fingerprint, receipt });
    return receipt;
  }
  async flush(options = {}) {
    const result = await this.client.request('flush', {}, options);
    this.dirty = result.pending_observations > 0;
    return result;
  }
  definition(tool) {
    if (!['search_objects', 'search_views', 'inspect_evidence', 'search_timeline'].includes(tool.name)) throw new Error('MEMORY_UNEXPECTED_TOOL');
    const parameters = structuredClone(tool.input_schema);
    parameters.properties.snapshot_version = { type: 'integer', minimum: 1,
      description: 'Use a returned snapshot version to inspect the same evidence; omit to query the latest admitted observation prefix.' };
    return { name: tool.name,
      description: `${tool.description} Results are past observed evidence, not current visibility or navigation success. Preserve snapshot_version when following evidence IDs.`,
      parameters, timeoutMs: this.config.requestTimeoutMs ?? 120000,
      isConcurrencySafe: () => false,
      output: { schema: { type: 'object', properties: { canonical: { type: 'object', additionalProperties: true }, images: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['canonical', 'images'], additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value.canonical) },
          ...value.images.flatMap((attachment, index) => [{ type: 'text', text: `Evidence image: ${value.canonical.image_sources[index].relative_path}` }, { type: 'image', attachment }])] },
      execute: (args, exec) => this.query(tool.name, args, exec),
    };
  }
  async query(tool, arguments_, exec = {}) {
    exec.signal?.throwIfAborted();
    await this.ingestQueue;
    const options = { signal: exec.signal, timeoutMs: this.config.requestTimeoutMs ?? 120000 };
    const started = Date.now();
    if (arguments_.snapshot_version === undefined && this.dirty) await this.flush(options);
    const { snapshot_version, ...argumentsRest } = arguments_;
    options.timeoutMs -= Date.now() - started;
    if (options.timeoutMs <= 0) throw new Error('MEMORY_QUERY_DEADLINE');
    const result = await this.client.request('query', { tool, arguments: argumentsRest,
      ...(this.currentPosition === undefined ? {} : { current_position: this.currentPosition }),
      ...(snapshot_version === undefined ? {} : { snapshot_version }) }, options);
    if (result.instance_model && result.instance_model !== this.instanceModel) throw new Error('MEMORY_RESULT_MODEL_MISMATCH');
    const images = [], imageSources = [];
    for (const source of result.images ?? []) {
      exec.signal?.throwIfAborted();
      const resolved = await realpath(source.path);
      const relative = path.relative(this.root, resolved);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('MEMORY_IMAGE_OUTSIDE_INSTANCE');
      images.push(await this.ctx.attachments.saveImage({ data: await readFile(resolved), mediaType: source.mime_type,
        name: `memory-${result.snapshot_version}-${path.basename(source.relative_path)}` }));
      imageSources.push({ relative_path: source.relative_path, snapshot_version: result.snapshot_version });
    }
    exec.signal?.throwIfAborted();
    const { images: _paths, ...canonical } = result;
    return { canonical: { ...canonical, image_sources: imageSources }, images };
  }
  close() { return this.client.close(); }
}

export function apply(ctx, config) {
  const memory = new NavigationMemory(ctx, config);
  ctx.effect(async () => {
    try { await memory.start(); }
    catch (error) { await memory.close().catch(() => undefined); throw error; }
    return () => memory.close();
  }, 'private prefix-only Evidence Atlas memory');
}
