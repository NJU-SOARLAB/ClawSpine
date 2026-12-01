import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from './memory-remote-plugin.mjs';

test('native remote memory delivers the padded pixels and explicit original ROI unchanged for either model', async () => {
  const memorySource = fileURLToPath(new URL('../memory', import.meta.url));
  // Exercise the actual shared delivery helper; no model, simulator or private evidence.
  const fixture = JSON.parse(execFileSync(process.env.CLAWSPINE_PYTHON ?? 'python3', ['-c', [
    'import base64,json,sys,tempfile',
    'from pathlib import Path',
    'from PIL import Image',
    'sys.path.insert(0,sys.argv[1])',
    'from sidecar import evidence_image_delivery',
    'with tempfile.TemporaryDirectory() as d:',
    ' root=Path(d);source=root/"crop.png";Image.new("RGB",(11,8),(5,7,9)).save(source)',
    ' result=evidence_image_delivery(source,"evidence/crops/crop.png",root/"delivery")',
    ' print(json.dumps({"canonical":{"snapshot_version":1,"packet":{"image_path":result["relative_path"]},"image_delivery":[{"relative_path":result["relative_path"],"snapshot_version":1,**result["delivery"]}]},"images":[{"data_base64":base64.b64encode(Path(result["path"]).read_bytes()).decode(),"media_type":result["mime_type"],"name":Path(result["path"]).name}]}))',
  ].join('\n'), memorySource], { encoding: 'utf8' }));
  for (const model of ['qwen3.8-flash', 'deepseek-v4.1-flash']) {
    const directory = await mkdtemp(path.join(tmpdir(), 'memory-delivery-'));
    const socketPath = path.join(directory, 'memory.sock');
    const server = net.createServer(socket => socket.on('data', bytes => {
      const request = JSON.parse(bytes.toString());
      const result = request.method === 'describe' ? { identity: { instance_model: model, episode_id: 'fixture' },
        tools: [{ name: 'search_objects', description: 'Fixture', input_schema: { type: 'object', properties: {} } }] } : fixture;
      socket.end(JSON.stringify({ id: request.id, result }) + '\n');
    }));
    try {
      await new Promise(resolve => server.listen(socketPath, resolve));
      const definitions = [], saved = [], effects = [];
      const ctx = { effect(fn) { effects.push(fn()); }, provide() {}, tools: { register(spec) { definitions.push(spec); } },
        attachments: { async saveImage(frame) {
          saved.push(frame);
          return { attachmentId: 'fixture', mediaType: frame.mediaType,
            width: frame.data.readUInt32BE(16), height: frame.data.readUInt32BE(20) };
        } } };
      apply(ctx, { socketPath, model, unitId: 'fixture' });
      await Promise.all(effects);
      const result = await definitions[0].execute({ snapshot_version: 1 }, {});
      assert.deepEqual(result.canonical, fixture.canonical);
      assert.deepEqual(result.canonical.image_delivery[0].content_box_xyxy, [0, 1, 11, 9]);
      assert.equal(result.images[0].width, 11); assert.equal(result.images[0].height, 11);
      assert.deepEqual(saved[0].data, Buffer.from(fixture.images[0].data_base64, 'base64'));
      const rendered = definitions[0].output.render({}, result);
      assert.deepEqual(JSON.parse(rendered[0].text).image_delivery, fixture.canonical.image_delivery);
      assert.equal(rendered[1].attachment, result.images[0]);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  }
});
