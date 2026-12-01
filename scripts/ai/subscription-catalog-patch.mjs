import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUBSCRIPTION_PROVIDER_PIN as pin } from './subscription-provider.mjs';

export const CATALOG_PATCH_ID = 'clawspine-subscriptions-0.9.0-last-known-catalog-v1';
const warning = 'this.options.onWarn?.(`codex model discovery failed; using the built-in catalog (${errorChain(error)})`);';
const files = ['lib/index.js', 'lib/providers/codex.js'];
const digest = text => createHash('sha256').update(text).digest('hex');

/** Small upstream compatibility fix; no model names, credentials or UI fork. */
export function patchCatalogSource(source) {
  if (source.includes('// ' + CATALOG_PATCH_ID)) return source;
  if (source.split(warning).length !== 2) throw new Error('Subscription catalog source changed; review the upstream fix before patching');
  const offset = source.indexOf(warning);
  const guard = source.slice(Math.max(0, offset - 1000), offset);
  if (!guard.includes('isDiscoveryAborted(error, signal)') || !guard.includes('isMissingOrInvalidCredential(error)')) {
    throw new Error('Subscription catalog authentication/cancellation guards changed');
  }
  const replacement = `// ${CATALOG_PATCH_ID}
            // Listing and capability resolution must retain the same last successful
            // account catalog during transient discovery failures. Logout/auth failure
            // and cancelled requests are handled by the upstream guards above.
            const known = catalog.lastKnown();
            if (known?.length) {
                this.options.onWarn?.('codex model discovery temporarily unavailable; using last successful catalog');
                return known.map(model => ({
                    provider, id: model.id, name: model.name,
                    ...(model.description === undefined ? {} : { description: model.description }),
                    inputModalities: CODEX_MODALITIES,
                    ...(model.priority === undefined ? {} : { priority: model.priority }),
                }));
            }
            ${warning}`;
  return source.replace(warning, replacement);
}

/**
 * Apply only after installation in the owned run profile, before starting DSH.
 * Atomic replacement avoids modifying a package-manager cache via hardlinks.
 * Both source shapes are checked before any write; the receipt has hashes only.
 */
export function applySubscriptionCatalogPatch(packageRoot) {
  for (const directory of [packageRoot, join(packageRoot, 'lib'), join(packageRoot, 'lib/providers')]) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Patch an isolated subscription package, not a linked shared store');
  }
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (manifest.name !== pin.packageName || manifest.version !== pin.version) {
    throw new Error('Subscription catalog patch requires the reviewed package version');
  }
  const changes = files.map(file => {
    const path = join(packageRoot, file), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Subscription catalog patch target must be a regular package file');
    const before = readFileSync(path, 'utf8'), after = patchCatalogSource(before);
    return { file, path, mode: stat.mode & 0o777, before, after };
  });
  for (const row of changes) {
    if (row.before === row.after) continue;
    const temporary = row.path + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, row.after, { flag: 'wx', mode: row.mode });
    renameSync(temporary, row.path);
  }
  return { patchId: CATALOG_PATCH_ID, package: pin.packageSpec,
    files: changes.map(row => ({ file: row.file, beforeSha256: digest(row.before), afterSha256: digest(row.after), changed: row.before !== row.after })) };
}
