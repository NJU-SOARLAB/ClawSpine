import { execFileSync } from 'node:child_process';

/**
 * Resolve host-specific credentials into the child process environment.
 * On macOS, `config.keychainCredentials` entries are fetched from Keychain via
 * `/usr/bin/security`. On other platforms (e.g. Linux), Keychain lookup is
 * skipped so standard environment variables are used without failing.
 */
export function resolveHostCredentials(config, env, platform = process.platform) {
  const entries = Object.entries(config?.keychainCredentials ?? {});
  if (!entries.length) return env;
  if (platform !== 'darwin') return env;
  for (const [name, { account, service }] of entries) {
    if (!env[name]) {
      env[name] = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-a', account, '-s', service, '-w'],
        { encoding: 'utf8', timeout: 10000 },
      ).trim();
    }
  }
  return env;
}
