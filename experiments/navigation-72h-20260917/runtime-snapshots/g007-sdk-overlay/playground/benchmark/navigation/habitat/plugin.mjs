/** Native DSH factual navigation tools. No model loop and no private evaluator. */
import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const name = 'clawspine-habitat-navigation';
export const inject = ['tools', 'attachments'];

export class HabitatClient {
  constructor(config) {
    if (!config.socketPath) throw new Error('HABITAT_SOCKET_REQUIRED');
    this.config = config;
  }
  request(method, params = {}, { signal } = {}) {
    signal?.throwIfAborted();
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
      const timer = setTimeout(() => finish(new Error('HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED')), this.config.timeoutMs ?? 30000);
      signal?.addEventListener('abort', abort, { once: true });
      socket.on('connect', () => socket.write(JSON.stringify({ id, method, params }) + '\n'));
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
    if (!config.unitId || !Array.isArray(config.actions) || !config.actions.includes('STOP')) throw new Error('HABITAT_PUBLIC_CONTRACT_REQUIRED');
    this.queue = Promise.resolve();
  }
  async result(method, params, exec = {}) {
    const response = await this.client.request(method, params, exec);
    if (response.unit_id !== this.config.unitId) throw new Error('HABITAT_UNIT_MISMATCH');
    const canonical = Object.fromEntries(factKeys.filter(k => response[k] !== undefined).map(k => [k, response[k]]));
    const images = [];
    // Depth is retained byte-for-byte as calibrated data, not normalized as RGB.
    // Memory pose ingest is blocked until a real admitted RGB-D estimator exists.
    for (const [sensor, frame] of Object.entries(response.frames ?? {})) {
      if (!['rgb', 'depth'].includes(sensor)) throw new Error('HABITAT_SENSOR_NOT_ALLOWED');
      if (frame.media_type !== 'image/png' || typeof frame.data_base64 !== 'string') throw new Error('HABITAT_FRAME_INVALID');
      if (sensor === 'rgb') {
        const attachment = await this.ctx.attachments.saveImage({ data: Buffer.from(frame.data_base64, 'base64'), mediaType: 'image/png', name: `observation-${response.observation_sequence}.png` });
        images.push(attachment);
      } else {
        const file = await this.ctx.attachments.saveFile({ data: Buffer.from(frame.data_base64, 'base64'), name: `depth-${response.observation_sequence}-millimeters.png` });
        canonical.depth = { encoding: frame.encoding, meters_per_unit: frame.meters_per_unit, width: frame.width, height: frame.height, file };
        // A trusted local observation consumer can use depth without a world pose.
        await this.config.onDepth?.({ sequence: response.observation_sequence, ...frame });
      }
    }
    return { canonical, images };
  }
  serialized(method, params, exec) {
    const run = this.queue.then(() => {
      exec?.signal?.throwIfAborted();
      return this.result(method, params, exec);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
  definitions() {
    const output = { schema: { type: 'object', properties: { canonical: { type: 'object', additionalProperties: true }, images: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['canonical', 'images'], additionalProperties: false },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result.canonical) }, ...result.images.map(attachment => ({ type: 'image', attachment }))] };
    return [
      { name: 'observe', description: 'Read current onboard RGB image and depth metadata. No goal verdict or world pose is available.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: (_args, exec) => this.serialized('observe', {}, exec) },
      { name: 'navigation_status', description: 'Read elapsed time, primitive count and factual terminal state; this does not judge task success.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        execute: (_args, exec) => this.serialized('status', {}, exec) },
      { name: 'navigation_act', description: 'Execute official discrete navigation primitives, returning a fresh onboard image. Every repeated primitive consumes a step and wall time. STOP ends this episode. Reuse the SAME invocation_id and arguments to resolve an uncertain RPC without repeating movement.',
        parameters: { type: 'object', properties: { action: { type: 'string', enum: this.config.actions }, repeat: { type: 'integer', minimum: 1, maximum: 20, default: 1 }, invocation_id: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['action', 'invocation_id'], additionalProperties: false },
        execute: (args, exec) => this.serialized('act', args, exec) },
    ].map(tool => ({ ...tool, output, timeoutMs: this.config.timeoutMs ?? 30000, isConcurrencySafe: () => false }));
  }
}

export function apply(ctx, config) {
  const navigation = new HabitatTools(ctx, config);
  for (const tool of navigation.definitions()) ctx.tools.register(tool);
  ctx.provide('clawspineHabitatNavigation', navigation);
}
