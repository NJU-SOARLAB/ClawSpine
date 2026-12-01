import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { providerDshHome } from '../dsh/provider-inheritance.mjs';
import { nativeModelSelection } from '../rsi/model-selection.mjs';

const require = createRequire(new URL('../../packages/dsh-bundle/package.json', import.meta.url));
const { parseDocument } = require('yaml');
const nativePackages = ['core', 'dsh-runtime', 'dsh-ui'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Read only the native model choice; never return provider settings or keys. */
export function resolveDojoModel(cfg = {}, env = process.env) {
  const settingsPath = join(providerDshHome(cfg.providerDshHome, env), 'settings.yaml');
  let inherited;
  if (existsSync(settingsPath)) {
    try {
      const stat = lstatSync(settingsPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error();
      // Inert YAML only. Unknown/custom tags are warnings and must not execute.
      const document = parseDocument(readFileSync(settingsPath, 'utf8'), { customTags: [] });
      if (document.errors.length || document.warnings.length) throw new Error();
      const settings = document.toJS({ maxAliasCount: 100 });
      if (settings != null && (typeof settings !== 'object' || Array.isArray(settings))) throw new Error();
      inherited = settings?.['agent-default-model'];
      if (inherited != null && (typeof inherited !== 'object' || Array.isArray(inherited))) throw new Error();
    } catch {
      // Parser excerpts can contain credentials from unrelated settings fields.
      throw new Error('Cannot read native model settings; inspect settings.yaml locally');
    }
  }
  const completeInherited = typeof inherited?.provider === 'string' && typeof inherited?.model === 'string';
  const inheritRoute = completeInherited && (cfg.modelProvider === undefined || cfg.modelProvider === inherited.provider);
  const values = {
    modelProvider: cfg.modelProvider ?? (completeInherited ? inherited.provider : undefined),
    model: cfg.model ?? (inheritRoute ? inherited.model : undefined),
    reasoningEffort: cfg.reasoningEffort ?? (inheritRoute ? inherited.reasoningEffort : undefined),
  };
  if (values.reasoningEffort !== undefined && (typeof values.reasoningEffort !== 'string'
    || !/^[\w.-]+$/.test(values.reasoningEffort))) throw new Error('Invalid native reasoning effort');
  const selection = nativeModelSelection(values);
  const explicit = ['modelProvider', 'model', 'reasoningEffort'].some(name => cfg[name] !== undefined);
  return { selection, source: explicit ? 'cli' : completeInherited ? 'dsh-settings' : 'default' };
}

/**
 * Freeze first-party runtime bytes while sharing the existing installed external
 * dependencies. This is a package snapshot, not a copy of the pnpm store: its
 * recorded installed dependency targets must remain available and unchanged.
 */
export function snapshotNativePackages(mainRepo, destination) {
  const root = resolve(mainRepo), target = resolve(destination);
  if (existsSync(target)) throw new Error('Native package snapshot requires a new destination');
  const paths = Object.fromEntries(nativePackages.map(name => [name, join(target, name)]));
  const sources = Object.fromEntries(nativePackages.map(name => [name, join(root, 'packages', name)]));
  // Validate all compiled inputs before creating an incomplete snapshot.
  for (const name of nativePackages) {
    const manifest = JSON.parse(readFileSync(join(sources[name], 'package.json'), 'utf8'));
    if (manifest.name !== '@clawspine/' + name || !lstatSync(join(sources[name], 'dist')).isDirectory()) {
      throw new Error('Native package must be built before snapshot: ' + name);
    }
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const files = [], links = [];
  function copyTree(source, output, relative) {
    const stat = lstatSync(source);
    if (stat.isDirectory()) {
      mkdirSync(output, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(source).sort()) copyTree(join(source, entry), join(output, entry), relative + '/' + entry);
    } else if (stat.isFile()) {
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      copyFileSync(source, output, constants.COPYFILE_EXCL);
      const bytes = readFileSync(output);
      files.push({ path: relative, sha256: sha256(bytes), size: bytes.length });
    } else {
      throw new Error('Native compiled snapshot cannot contain links or special files: ' + relative);
    }
  }
  for (const name of nativePackages) {
    copyTree(join(sources[name], 'package.json'), join(paths[name], 'package.json'), name + '/package.json');
    copyTree(join(sources[name], 'dist'), join(paths[name], 'dist'), name + '/dist');
  }
  function linkPackage(name, packageName) {
    const source = join(sources[name], 'node_modules', packageName);
    const ownName = packageName.startsWith('@clawspine/') ? packageName.slice('@clawspine/'.length) : undefined;
    if (ownName !== undefined && !Object.hasOwn(paths, ownName)) {
      throw new Error('Unfrozen first-party dependency: ' + packageName);
    }
    const dependency = ownName === undefined ? realpathSync(source) : paths[ownName];
    const output = join(paths[name], 'node_modules', packageName);
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    symlinkSync(dependency, output, 'dir');
    const manifest = join(dependency, 'package.json');
    links.push({ path: name + '/node_modules/' + packageName, target: dependency,
      kind: ownName === undefined ? 'installed' : 'snapshot',
      ...(existsSync(manifest) ? { packageJsonSha256: sha256(readFileSync(manifest)) } : {}) });
  }
  for (const name of nativePackages) {
    const modules = join(sources[name], 'node_modules');
    if (!existsSync(modules)) continue;
    for (const entry of readdirSync(modules).sort()) {
      // Build executables, test caches and package-manager metadata are not runtime dependencies.
      if (entry.startsWith('.')) continue;
      if (entry.startsWith('@')) {
        for (const child of readdirSync(join(modules, entry)).sort()) linkPackage(name, entry + '/' + child);
      } else linkPackage(name, entry);
    }
  }
  return { paths, files, links };
}
