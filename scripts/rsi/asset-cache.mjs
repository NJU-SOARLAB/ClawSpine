import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Public immutable HTTP asset bytes only; never copy active cache locks. */
export function seedAssetCache(cacheRoot, seed) {
  if (!seed) return { seeded: false };
  const target = join(cacheRoot, 'ov/client');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const name of ['https', '_cache.json']) {
    const source = join(seed, name);
    if (!existsSync(source)) throw new Error('Incomplete public asset cache seed');
    cpSync(source, join(target, name), { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
  }
  return { seeded: true, source: seed, scope: 'public-HTTP-assets-only-no-locks-or-client-temp' };
}
