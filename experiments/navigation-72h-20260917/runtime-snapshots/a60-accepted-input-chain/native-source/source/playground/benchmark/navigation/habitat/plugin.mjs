/** Native DSH factual navigation tools. No model loop and no private evaluator. */
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { rpcTimeout, ToolBudget } from './io-deadline.mjs';

export const name = 'clawspine-habitat-navigation';
export const inject = ['tools', 'attachments'];

export class HabitatClient {
  constructor(config) {
    if (!config.socketPath) throw new Error('HABITAT_SOCKET_REQUIRED');
    this.config = config;
  }
  request(method, params = {}, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const timeout = rpcTimeout(this.config.timeoutMs ?? 30000, options);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.config.socketPath);
      let data = '', settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        socket.destroy();
        error ? reject(error) : resolve(value);
      };
      // Cancellation never claims the backend action stopped. The worker has an
      // independent admin stop/deadline; caller can inspect the same invocation.
      const abort = () => finish(new Error('HABITAT_CANCELLED_ACTION_MAY_HAVE_EXECUTED'));
      const timer = setTimeout(() => finish(new Error('HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED')), timeout);
      signal?.addEventListener('abort', abort, { once: true });
      socket.on('connect', () => {
        if (settled || signal?.aborted) return abort();
        try { rpcTimeout(timeout, options); } catch (error) { return finish(error); }
        socket.write(JSON.stringify({ id, method, params }) + '\n');
      });
      socket.on('error', () => finish(new Error('HABITAT_TRANSPORT_ERROR')));
      socket.on('end', () => finish(new Error('HABITAT_INCOMPLETE_RESPONSE')));
      socket.on('data', chunk => {
        data += chunk.toString('utf8');
        if (Buffer.byteLength(data) > 16 * 1024 * 1024) return finish(new Error('HABITAT_RESPONSE_TOO_LARGE'));
        const end = data.indexOf('\n');
        if (end < 0) return;
        try {
          const response = JSON.parse(data.slice(0, end));
          if (response.id !== id) throw new Error('HABITAT_RESPONSE_ID_MISMATCH');
          if (response.error) throw new Error(`HABITAT_BACKEND:${response.error}`);
          finish(null, response.result);
        } catch (error) { finish(error); }
      });
    });
  }
}

const factKeys = ['unit_id', 'observation_sequence', 'primitive_steps', 'max_primitive_steps', 'elapsed_seconds', 'terminal', 'released', 'invocation_id', 'executed_primitives', 'pose_source'];

export class HabitatTools {
  constructor(ctx, config, client = new HabitatClient(config)) {
    this.ctx = ctx;
    this.config = config;
    this.client = client;
    if (!config.unitId || !Array.isArray(config.actions) || !config.actions.some(x => ['STOP', 'ANSWER'].includes(x))) throw new Error('HABITAT_PUBLIC_CONTRACT_REQUIRED');
    this.queue = Promise.resolve();
  }
  async result(method, params, exec = {}) {
    const budget = new ToolBudget(method, exec, this.config.timeoutMs ?? 30000, this.config.onIoPhase, params?.invocation_id);
    try { return await this.withBudget(method, params, budget); } finally { budget.close(); }
  }
  async withBudget(method, params, budget) {
    const response = await budget.phase('body_rpc', () => {
      budget.check(); budget.dispatched = ['act', 'answer'].includes(method);
      return this.client.request(method, params, budget.options());
    });
    if (response.unit_id !== this.config.unitId) throw new Error('HABITAT_UNIT_MISMATCH');
    const canonical = Object.fromEntries(factKeys.filter(k => response[k] !== undefined).map(k => [k, response[k]]));
    const images = [];
    if (response.public_goal && this.config.enablePublicGoal) {
      const goal = response.public_goal;
      const keys = ['kind', 'text', 'category', 'subgoal_index', 'subgoal_count', 'answer_options',
        'answer_vocabulary_size', 'answer_vocabulary_sha256', 'answer_action', 'answer_id_semantics'];
      canonical.public_goal = Object.fromEntries(keys.filter(k => goal[k] !== undefined).map(k => [k, goal[k]]));
      if (goal.kind === 'image') {
        if (goal.image?.media_type !== 'image/png') throw new Error('HABITAT_PUBLIC_GOAL_IMAGE_INVALID');
        images.push(await budget.phase('attachment_goal', () => this.ctx.attachments.saveImage({ data: Buffer.from(goal.image.data_base64, 'base64'),
          mediaType: 'image/png', name: `goal-${goal.subgoal_index}.png` })));
        canonical.public_goal.image_attachment_index = 0;
      }
    }
    // Depth is retained byte-for-byte as calibrated data, not normalized as RGB.
    for (const [sensor, frame] of Object.entries(response.frames ?? {})) {
      if (!['rgb', 'depth'].includes(sensor)) throw new Error('HABITAT_SENSOR_NOT_ALLOWED');
      if (frame.media_type !== 'image/png' || typeof frame.data_base64 !== 'string') throw new Error('HABITAT_FRAME_INVALID');
      if (sensor === 'rgb') {
        const attachment = await budget.phase('attachment_rgb', () => this.ctx.attachments.saveImage({ data: Buffer.from(frame.data_base64, 'base64'), mediaType: 'image/png', name: `observation-${response.observation_sequence}.png` }));
        images.push(attachment);
      } else {
        const file = await budget.phase('attachment_depth', () => this.ctx.attachments.saveFile({ data: Buffer.from(frame.data_base64, 'base64'), name: `depth-${response.observation_sequence}-millimeters.png` }));
        canonical.depth = { encoding: frame.encoding, meters_per_unit: frame.meters_per_unit, width: frame.width, height: frame.height, file };
        // A trusted local observation consumer can use depth without a world pose.
        if (this.config.onDepth) await budget.phase('depth_consumer', () => this.config.onDepth({ sequence: response.observation_sequence, ...frame }));
      }
    }
    if (this.config.enableEstimatedPose && response.frames) {
      const pose = response.pose;
      if (pose?.source !== 'estimated_rgbd_orb_pnp_v1') throw new Error('HABITAT_ESTIMATED_POSE_SOURCE_REQUIRED');
      const matrix = pose.camera_to_world;
      if (matrix !== null && (!Array.isArray(matrix) || matrix.length !== 4 ||
          matrix.some(row => !Array.isArray(row) || row.length !== 4 || row.some(n => !Number.isFinite(n))))) {
        throw new Error('HABITAT_ESTIMATED_POSE_INVALID');
      }
      canonical.pose = { source: pose.source, camera_to_world: matrix, tracking_status: pose.tracking_status,
        quality: pose.quality ?? null };
      canonical.timestamp_seconds = response.timestamp_seconds;
      canonical.intrinsics = response.intrinsics;
      canonical.depth_intrinsics = response.depth_intrinsics;
    }
    if (this.config.enableMemoryIngest && response.frames) {
      const memory = this.ctx.clawspineNavigationMemory;
      if (!memory?.ingestHabitatObservation) throw new Error('HABITAT_MEMORY_NOT_READY');
      const wallRemaining = ((this.config.wallSeconds ?? 600) - response.elapsed_seconds) * 1000;
      if (!Number.isFinite(wallRemaining) || wallRemaining <= 0) throw new Error('HABITAT_MEMORY_WALL_DEADLINE');
      canonical.memory_ingest = await budget.phase('memory_ingest', () =>
        memory.ingestHabitatObservation(response, budget.options(wallRemaining)), wallRemaining);
    }
    return { canonical, images };
  }
  serialized(method, params, exec = {}) {
    const budget = new ToolBudget(method, exec, this.config.timeoutMs ?? 30000, this.config.onIoPhase, params?.invocation_id);
    const predecessor = this.queue;
    const run = (async () => {
      try {
        await budget.phase('queue', () => predecessor);
        return await this.withBudget(method, params, budget);
      } finally { budget.close(); }
    })();
    // Preserve prior ordering even when an enqueued operation expires first.
    this.queue = Promise.allSettled([predecessor, run]).then(() => undefined);
    return run;
  }
  definitions() {
    const output = { schema: { type: 'object', properties: { canonical: { type: 'object', additionalProperties: true }, images: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['canonical', 'images'], additionalProperties: false },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result.canonical) }, ...result.images.map(attachment => ({ type: 'image', attachment }))] };
    return [
      { name: 'observe', description: 'Read current onboard RGB image, depth metadata and configured estimated local pose. No goal verdict or true world pose is available.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: (_args, exec) => this.serialized('observe', {}, exec) },
      { name: 'navigation_status', description: 'Read elapsed time, primitive count and factual terminal state; this does not judge task success.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: (_args, exec) => this.serialized('status', {}, exec) },
      { name: 'navigation_act', description: 'Execute official discrete navigation primitives, returning a fresh onboard image. Every repeated primitive consumes a step and wall time. '
          + (this.config.actions.includes('SUBTASK_STOP')
            ? 'SUBTASK_STOP declares the current subgoal finished and advances to the next original goal, preserving the session, body, memory and remaining budget. The final SUBTASK_STOP ends the sequence. STOP ends the whole episode; it does not finish the remaining subgoals. '
            : 'STOP ends this episode. ')
          + 'Reuse the SAME invocation_id and arguments to resolve an uncertain RPC without repeating movement.',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: this.config.actions.filter(x => x !== 'ANSWER') }, repeat: { type: 'integer', minimum: 1, maximum: 20, default: 1 }, invocation_id: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['action', 'invocation_id'], additionalProperties: false },
        execute: (args, exec) => this.serialized('act', args, exec) },
      ...(this.config.actions.includes('ANSWER') ? [{ name: 'navigation_answer',
        description: 'Submit an answer_id from the public frozen vocabulary and end this episode. No correctness feedback is returned. Counts as one primitive and all wall time applies.',
        parameters: { type: 'object', properties: { answer_id: { type: 'integer', minimum: 0 }, invocation_id: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['answer_id', 'invocation_id'], additionalProperties: false },
        execute: (args, exec) => this.serialized('answer', args, exec) }] : []),
    ].map(tool => ({ ...tool, output, timeoutMs: this.config.timeoutMs ?? 30000, isConcurrencySafe: () => false }));
  }
}

export function apply(ctx, config) {
  const register = context => {
    const navigation = new HabitatTools(context, config);
    for (const tool of navigation.definitions()) context.tools.register(tool);
    context.provide('clawspineHabitatNavigation', navigation);
  };
  if (config.enableMemoryIngest) {
    return ctx.inject(['tools', 'attachments', 'clawspineNavigationMemory'], register);
  }
  return register(ctx);
}
