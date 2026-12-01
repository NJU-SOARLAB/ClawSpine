/** File-only composition of an explicitly verified, installed native closure.
 * No package downloads, dependency resolver, Core edits or inherited DSH home.
 * The caller verifies the immutable source publication before invoking this.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function prepareOfflineNativeProfile({ mainRepo, playground, profile, dshHome }) {
  const directory = join(dshHome, 'profiles', profile);
  const manifestPath = join(directory, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.dsh?.profile?.bundles) || Object.keys(manifest.dependencies ?? {}).length)
    throw new Error('FRESH_DEFAULT_NATIVE_PROFILE_REQUIRED');
  const packages = [
    ...['core', 'dsh-runtime', 'dsh-ui'].map(name => ['@clawspine/' + name, join(mainRepo, 'packages', name)]),
    ...['platform-g1', 'platform-g1-dsh', 'platform-g1-arena-dsh'].map(name => ['@clawspine/' + name, join(playground, 'packages', name)]),
  ];
  const store = join(mainRepo, 'node_modules/.pnpm');
  const cordis = readdirSync(store).filter(name => name.startsWith('@deepseek-ai+dsh-tool-cordis@0.2.2-rc.5_') || name === '@deepseek-ai+dsh-tool-cordis@0.2.2-rc.5');
  if (cordis.length !== 1) throw new Error('ONE_PINNED_INSTALLED_CORDIS_REQUIRED');
  packages.push(['@deepseek-ai/dsh-tool-cordis', join(store, cordis[0], 'node_modules/@deepseek-ai/dsh-tool-cordis')]);
  // Validate the entire closure selection before creating any profile links.
  const selected = packages.map(([name, path]) => {
    const source = realpathSync(path), bytes = readFileSync(join(source, 'package.json'));
    const descriptor = JSON.parse(bytes);
    if (descriptor.name !== name || !descriptor.version || descriptor.dsh?.bundle?.patch !== undefined)
      throw new Error('UNEXPECTED_NATIVE_PROFILE_PACKAGE');
    if (name === '@deepseek-ai/dsh-tool-cordis' && descriptor.version !== '0.2.2-rc.5')
      throw new Error('PINNED_CORDIS_VERSION_MISMATCH');
    const target = join(directory, 'node_modules', name);
    if (existsSync(target)) throw new Error('PRESERVE_EXISTING_PROFILE_DEPENDENCY');
    return { name, source, target, version: descriptor.version, packageSha256: createHash('sha256').update(bytes).digest('hex') };
  });
  manifest.dependencies = {};
  for (const item of selected) {
    mkdirSync(dirname(item.target), { recursive: true });
    symlinkSync(item.source, item.target, 'dir');
    manifest.dependencies[item.name] = 'link:' + item.source;
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return { method: 'verified-installed-native-packages', packageManagerInvoked: false, downloads: false,
    inheritedDshHome: false, packages: selected.map(({ target, ...item }) => item) };
}
