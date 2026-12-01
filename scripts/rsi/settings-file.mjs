import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { requirePrivateDirectory } from '../arena/launch-support.mjs';

export const defaultNativeSettingsFile = () => join(homedir(), '.local/state/clawspine/settings/native.json');

/** Settings outlive isolated run directories. The plugin owns their schema;
 * the launcher only prepares a small, non-secret JSON file for both processes.
 * Mount its directory, not the inode: atomic settings saves must reach Isaac. */
export function prepareNativeSettingsFile(file = defaultNativeSettingsFile()) {
  const path = resolve(file), directory = dirname(path);
  if (['/', homedir(), '/tmp', '/var/tmp'].includes(directory)) {
    throw new Error('Use a dedicated ClawSpine settings directory');
  }
  requirePrivateDirectory(directory);
  if (!existsSync(path)) writeFileSync(path, '{}\n', { mode: 0o600, flag: 'wx' });
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) throw new Error('Expected a small JSON settings file');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Settings must be a JSON object');
  return { path, directory, settings };
}
