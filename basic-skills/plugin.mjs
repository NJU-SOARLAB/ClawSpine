import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const name = 'clawspine-basic-skills';
export const inject = ['clawspineRobot', 'tools', 'attachments'];
const root = dirname(fileURLToPath(import.meta.url));
const output = { schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
const camera = { type: 'object', properties: {
  tool: { type: 'string', enum: ['read_camera', 'read_third_person'] },
  args: { type: 'object', properties: {
    eye: { type: 'string', enum: ['left', 'right'] },
    resolution: { type: 'string', enum: ['half', 'full'] },
  }, additionalProperties: false },
}, required: ['tool', 'args'], additionalProperties: false };

export function validateEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('Basic policy endpoint must be a credential-free loopback HTTP origin');
  return url.origin;
}

export async function apply(ctx) {
  const catalog = JSON.parse(await readFile(join(root, 'catalog.json'), 'utf8'));
  const deployment = JSON.parse(await readFile(join(root, 'deployment.json'), 'utf8'));
  ctx.tools.register({ name: 'list_basic_skills',
    description: 'List installed optional robot skills and actual running backends. Choose whether to use them.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }, output,
    execute: async () => ({ ...catalog, deployment }), isConcurrencySafe: () => true });
  ctx.tools.register({ name: 'pi05_infer',
    description: 'Optionally query pretrained π0.5 using explicitly selected permitted cameras, raw 32D state and prompt. Save raw action chunk; performs no robot actuation.',
    parameters: { type: 'object', properties: {
      prompt: { type: 'string' },
      state: { type: 'array', items: { type: 'number' } },
      images: { type: 'object', properties: { base_0_rgb: camera, left_wrist_0_rgb: camera, right_wrist_0_rgb: camera }, additionalProperties: false },
    }, required: ['prompt', 'state', 'images'], additionalProperties: false }, output,
    timeoutMs: 180000, isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      ctx.clawspineRobot.requireCaller(exec);
      if (!args.prompt?.trim() || args.state?.length !== 32 || args.state.some(v => !Number.isFinite(v))
        || !args.images || !Object.keys(args.images).length) throw new Error('PI05_REQUIRES_PROMPT_32D_STATE_AND_IMAGES');
      if (!deployment.pi05?.endpoint) throw new Error('PI05_BACKEND_UNAVAILABLE');
      const endpoint = validateEndpoint(deployment.pi05.endpoint), images = {}, captures = {};
      for (const [slot, selector] of Object.entries(args.images)) {
        const observation = await ctx.clawspineRobot.callTool(selector.tool, selector.args, exec);
        if (!observation.image) throw new Error('PI05_CAMERA_IMAGE_UNAVAILABLE');
        const image = await ctx.attachments.readImage(observation.image, exec.signal);
        images[slot] = Buffer.from(image.data).toString('base64');
        captures[slot] = { source: selector, ...observation.canonical };
      }
      exec.signal.throwIfAborted();
      const response = await fetch(endpoint + '/infer', { method: 'POST',
        headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ prompt: args.prompt, state: args.state, images }),
        signal: AbortSignal.any([exec.signal, AbortSignal.timeout(175000)]) });
      if (!response.ok) throw new Error('PI05_INFERENCE_HTTP_' + response.status + ': ' + (await response.text()).slice(0, 1000));
      const result = await response.json();
      exec.signal.throwIfAborted();
      if (!Array.isArray(result.actions) || result.actions.length !== 50 || result.actions.some(row => !Array.isArray(row) || row.length !== 32 || row.some(v => !Number.isFinite(v))))
        throw new Error('PI05_INVALID_ACTION_CHUNK');
      const directory = join(root, 'outputs'); await mkdir(directory, { recursive: true });
      const path = join(directory, 'pi05-' + randomUUID() + '.json');
      await writeFile(path, JSON.stringify({ ...result, captures }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      const { actions, ...metadata } = result;
      return { path, shape: [actions.length, actions[0].length], captures, metadata, robotCommandsIssued: 0 };
    },
  });
}
