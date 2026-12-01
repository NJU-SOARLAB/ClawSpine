import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareNativeSettingsFile } from '../scripts/rsi/settings-file.mjs';
import { rsiOptions } from '../scripts/launch_dsh_rsi.mjs';
import { nativeRsiPatch } from '../scripts/rsi/profile.mjs';

test('launcher preserves settings across new runs instead of overwriting user choices', () => {
  const directory = mkdtempSync(join(tmpdir(), 'clawspine-settings-test-'));
  const path = join(directory, 'native.json');
  assert.deepEqual(prepareNativeSettingsFile(path).settings, {});
  const settings = { privilegedInfo: true, logging: { full: true } };
  writeFileSync(path, JSON.stringify(settings));
  assert.deepEqual(prepareNativeSettingsFile(path).settings, settings);
  assert.deepEqual(JSON.parse(readFileSync(path)), settings);
  assert.equal(rsiOptions(['--settings-file', path]).settingsFile, path);
  const patch = nativeRsiPatch({ runDir: '/tmp/test-run', workspace: '/tmp/agent', backendPort: 28561, settingsPath: path });
  assert.ok(patch.includes(JSON.stringify(path)));
});

test('settings require a dedicated directory and a JSON object', () => {
  assert.throws(() => prepareNativeSettingsFile('/tmp/clawspine.json'), /dedicated/);
  const directory = mkdtempSync(join(tmpdir(), 'clawspine-settings-invalid-'));
  const path = join(directory, 'native.json');
  writeFileSync(path, '[]');
  assert.throws(() => prepareNativeSettingsFile(path), /JSON object/);
});
