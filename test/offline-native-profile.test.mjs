import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { prepareOfflineNativeProfile } from '../scripts/rsi/offline-profile.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'offline-native-profile-'));
  const mainRepo = join(root, 'source'), playground = join(mainRepo, 'playground');
  const dshHome = join(root, 'dsh-home'), profile = 'rsi', directory = join(dshHome, 'profiles', profile);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }));
  const packages = [
    ...['core', 'dsh-runtime', 'dsh-ui'].map(n => ['@clawspine/' + n, join(mainRepo, 'packages', n), '0.1.0']),
    ...['platform-g1', 'platform-g1-dsh', 'platform-g1-arena-dsh'].map(n => ['@clawspine/' + n, join(playground, 'packages', n), '0.1.0']),
    ['@deepseek-ai/dsh-tool-cordis', join(mainRepo, 'node_modules/.pnpm/@deepseek-ai+dsh-tool-cordis@0.2.2-rc.5_peers/node_modules/@deepseek-ai/dsh-tool-cordis'), '0.2.2-rc.5'],
  ];
  for (const [name, path, version] of packages) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version, main: 'index.cjs' }));
    writeFileSync(join(path, 'index.cjs'), 'module.exports = ' + JSON.stringify(name));
  }
  return { mainRepo, playground, dshHome, profile, directory, packages };
}

test('offline profile resolves exactly the selected packages without editing immutable sources', () => {
  const cfg = fixture(), before = cfg.packages.map(([, p]) => readFileSync(join(p, 'package.json'), 'utf8'));
  const receipt = prepareOfflineNativeProfile(cfg), require = createRequire(join(cfg.directory, 'actor.cjs'));
  assert.equal(receipt.packageManagerInvoked, false);
  assert.equal(receipt.downloads, false);
  assert.equal(receipt.packages.length, 7);
  for (const [index, [name, source]] of cfg.packages.entries()) {
    assert.equal(require(name), name);
    assert.equal(realpathSync(join(cfg.directory, 'node_modules', name)), source);
    assert.equal(readFileSync(join(source, 'package.json'), 'utf8'), before[index]);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(cfg.directory, 'package.json'))).dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']);
  assert.throws(() => prepareOfflineNativeProfile(cfg), /FRESH_DEFAULT_NATIVE_PROFILE_REQUIRED/);
});

test('a wrong pinned dependency or unexpected bundle fails before any profile mutation', () => {
  for (const replacement of [{ name: '@deepseek-ai/dsh-tool-cordis', version: '0.1.5-rc.1' }, { name: '@deepseek-ai/dsh-tool-cordis', version: '0.2.2-rc.5', dsh: { bundle: { patch: 'changed.yml' } } }]) {
    const cfg = fixture(), profile = join(cfg.directory, 'package.json'), before = readFileSync(profile, 'utf8');
    writeFileSync(join(cfg.packages.at(-1)[1], 'package.json'), JSON.stringify(replacement));
    assert.throws(() => prepareOfflineNativeProfile(cfg), /PINNED_CORDIS_VERSION_MISMATCH|UNEXPECTED_NATIVE_PROFILE_PACKAGE/);
    assert.equal(readFileSync(profile, 'utf8'), before);
  }
});
