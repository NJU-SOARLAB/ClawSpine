import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** A reviewed third-party DSH provider, not an alternative robot runtime. */
export const SUBSCRIPTION_PROVIDER_PIN = Object.freeze({
  packageName: 'dsh-plugin-subscriptions',
  version: '0.9.0',
  packageSpec: 'dsh-plugin-subscriptions@0.9.0',
  repository: 'https://github.com/V1ki/dsh-plugin-subscriptions',
  commit: '49c94a6b9916843708273847fb9a244026500629',
  integrity: 'sha512-uicWKIXJ7lUTHSZCt9dIF/LXz3gL39koSKAExnqQVOUzm1J5Vb1wE3eJw04aM0XaG9UGTsGLfPoHXxJ96sLuQQ==',
  dshVersion: '0.1.5-rc.2',
  provider: 'codex',
  model: 'gpt-6-astra',
  codexClientVersion: '0.153.4',
});

export const DEFAULT_SUBSCRIPTION_DSH_HOME = join(
  homedir(), '.local/state/clawspine/dsh-subscriptions-login/dsh-home',
);

function absolutePath(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  return resolve(value);
}

/**
 * Upstream 0.9.0 has no authFile setting. Each isolated run uses a distinct
 * profile in a persistent DSH_HOME, or attaches only its plugin state directory
 * to an isolated run home with attachSubscriptionStore. OAuth is never copied. Reject
 * invented overrides instead of silently loading the wrong credentials.
 */
export function subscriptionAuthPath({ dshHome = DEFAULT_SUBSCRIPTION_DSH_HOME, authFile } = {}) {
  const home = absolutePath(dshHome, 'dshHome');
  const expected = join(home, 'plugins/subscriptions/auth.json');
  if (authFile !== undefined && absolutePath(authFile, 'authFile') !== expected) {
    throw new Error('dsh-plugin-subscriptions 0.9.0 has no authFile override; use attachSubscriptionStore to share only its private plugin state directory. Do not copy OAuth credentials.');
  }
  return expected;
}

/** Metadata only: this intentionally never reads a credential or account. */
export function inspectSubscriptionAuthHome(options = {}) {
  const authFile = subscriptionAuthPath(options);
  const dshHome = resolve(options.dshHome ?? DEFAULT_SUBSCRIPTION_DSH_HOME);
  const paths = [dshHome, join(dshHome, 'plugins'), join(dshHome, 'plugins/subscriptions'), authFile];
  const entries = paths.map((path, index) => {
    try {
      const stat = lstatSync(path);
      const expectedMode = index === 3 ? 0o600 : 0o700;
      return {
        path, exists: true,
        mode: (stat.mode & 0o777).toString(8),
        ownedByCurrentUser: typeof process.getuid !== 'function' || stat.uid === process.getuid(),
        kind: stat.isSymbolicLink() ? 'symlink' : stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other',
        private: (stat.mode & 0o077) === 0 && (stat.mode & expectedMode) === expectedMode,
      };
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Cannot stat subscription credential path (${error.code ?? 'unknown'}); contents were not read.`);
      return { path, exists: false };
    }
  });
  const available = entries.every((entry, index) => entry.exists
    && entry.ownedByCurrentUser && entry.private && entry.kind === (index === 3 ? 'file' : 'directory'));
  return {
    dshHome, authFile, entries,
    credentialFileAvailable: available,
    authenticated: 'not-checked',
    modelAvailable: 'not-checked',
    nextStep: available
      ? 'Use the plugin status and live model catalog in this DSH_HOME; a file does not prove a working login or model entitlement.'
      : 'Open this DSH_HOME web profile, Settings → Subscriptions → ChatGPT (Codex) → Connect. Only the user performs OAuth.',
  };
}

/**
 * Reuse only this provider's owner-only state, not DSH sessions/settings/home.
 * Upstream writes tokens using atomic rename; linking the containing directory
 * keeps refreshes in the original store. A file symlink would not do that.
 * The caller must stop the login host before starting the simulation host:
 * upstream serializes token writes within one process, not across DSH hosts.
 */
export function attachSubscriptionStore({ dshHome, sourceDshHome = DEFAULT_SUBSCRIPTION_DSH_HOME } = {}) {
  const targetHome = absolutePath(dshHome, 'dshHome');
  const sourceHome = absolutePath(sourceDshHome, 'sourceDshHome');
  if (targetHome === sourceHome) throw new Error('Use an isolated run DSH_HOME; do not attach a home to itself');
  const source = inspectSubscriptionAuthHome({ dshHome: sourceHome });
  if (!source.credentialFileAvailable) throw new Error('Subscription OAuth store missing or unsafe; complete plugin login in the owner-only source home first');
  const sourceDirectory = join(sourceHome, 'plugins/subscriptions');
  // Validate first; never change permissions of an existing user directory.
  for (const directory of [targetHome, join(targetHome, 'plugins')]) {
    try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch (error) {
      throw new Error(`Cannot prepare isolated subscription directory (${error.code ?? 'unknown'})`);
    }
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0
      || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('Isolated DSH_HOME and plugins directory must be current-user owned private directories, not symlinks');
    }
  }
  const targetDirectory = join(targetHome, 'plugins/subscriptions');
  let existing;
  try { existing = lstatSync(targetDirectory); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (existing) {
    if (!existing.isSymbolicLink() || resolve(join(targetHome, 'plugins'), readlinkSync(targetDirectory)) !== sourceDirectory) {
      throw new Error('Refusing to replace existing subscription state or a link to another store');
    }
  } else {
    symlinkSync(sourceDirectory, targetDirectory, 'dir');
  }
  if (realpathSync(targetDirectory) !== realpathSync(sourceDirectory)) throw new Error('Subscription store link does not resolve to its declared owner');
  return {
    kind: 'shared-plugin-state-directory',
    dshHome: targetHome, sourceDshHome: sourceHome,
    sourceDirectory, targetDirectory,
    authFile: join(targetDirectory, 'auth.json'),
    credentialCopied: false,
    sharesDshSessions: false,
    requiresSingleHostWriter: true,
  };
}

function pluginConfig() {
  return {
    providers: ['codex'],
    codexClientVersion: SUBSCRIPTION_PROVIDER_PIN.codexClientVersion,
    streamIdleTimeoutMs: 30000,
    // Outer runs have bounded deadlines; never park a robot task for six hours.
    // Upstream's finite retry policy still applies; this is not a Safety timeout.
    rateLimit: { wait: false, maxWaitMs: 60000 },
    // Keep the selected account/model route; do not silently fall back to pools.
    pool: { enabled: false, autoAccounts: false },
  };
}

function subscriptionRow(pluginRoot) {
  if (pluginRoot !== undefined) {
    const root = absolutePath(pluginRoot, 'pluginRoot');
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (manifest.name !== SUBSCRIPTION_PROVIDER_PIN.packageName || manifest.version !== SUBSCRIPTION_PROVIDER_PIN.version) {
      throw new Error('Subscription plugin package identity does not match the reviewed pin');
    }
    return { id: 'llm-subscriptions', name: join(root, 'lib/index.js'), disabled: false, config: pluginConfig() };
  }
  return { id: 'llm-subscriptions', name: SUBSCRIPTION_PROVIDER_PIN.packageName, disabled: false, config: pluginConfig() };
}

// JSON flow mappings are YAML 1.2. A real YAML list (not a JSON root array)
// can also be appended to the existing line-oriented model-profile overlay.
const yamlRows = rows => `${rows.map(row => `- ${JSON.stringify(row)}`).join('\n')}\n`;

/** Paths are quoted safely and no secret value is emitted. */
export function makeSubscriptionLoginOverlay({ dshHome, authFile, pluginRoot } = {}) {
  subscriptionAuthPath({ dshHome, authFile });
  return yamlRows([subscriptionRow(pluginRoot)]);
}

/** Optional, public DSH request/context hooks; no subscription or Core fork. */
export function subscriptionUltraCompatibilityRow() {
  return { id: 'clawspine-codex-ultra', name: '@clawspine/dsh-runtime/codex-ultra' };
}

/**
 * Append after the existing DeepSeek YAML overlay. Mission/vision/whole-body
 * use GPT-6; async Safety and Maintenance retain the existing DeepSeek route.
 * Model access must still be proven by the upstream authenticated live catalog.
 */
export function makeSubscriptionOverlay({ dshHome, authFile, pluginRoot } = {}) {
  subscriptionAuthPath({ dshHome, authFile });
  const route = { provider: SUBSCRIPTION_PROVIDER_PIN.provider, model: SUBSCRIPTION_PROVIDER_PIN.model };
  const deepseek = { provider: 'deepseek-official', model: 'deepseek-flash' };
  return yamlRows([
    subscriptionRow(pluginRoot),
    { insert: [subscriptionUltraCompatibilityRow()] },
    { id: 'agent-default-model', config: route },
    { id: 'clawspine-dsh-runtime', config: { modelRoles: [
      { role: 'reasoning', ...route, requiredModalities: ['text'], maxTokens: 8192 },
      { role: 'vision', ...route, requiredModalities: ['text', 'image'], maxTokens: 4096 },
      { role: 'whole-body', ...route, requiredModalities: ['text', 'image'], maxTokens: 8192 },
      { role: 'fast-safety', ...deepseek, requiredModalities: ['text'], maxTokens: 512 },
      { role: 'maintenance', ...deepseek, requiredModalities: ['text'], maxTokens: 2048 },
    ] } },
  ]);
}
