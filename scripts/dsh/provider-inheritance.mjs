import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { credentialPath, readCredential } from '../ai/credentials.mjs';

const require = createRequire(new URL('../../packages/dsh-bundle/package.json', import.meta.url));
const { parseDocument } = require('yaml');
// These are the native alpha provider namespaces, not a second provider registry.
const namespaces = ['llm-deepseek', 'llm-pi-ai', 'web-search-deepseek'];
const standardVariables = [
  'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_ENDPOINT', 'OPENROUTER_API_KEY',
  'GROQ_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY', 'CEREBRAS_API_KEY', 'SAMBANOVA_API_KEY',
];

/** Match DSH's own home resolution, before the launcher installs its run home. */
export function providerDshHome(explicit, env = process.env, userHome = homedir()) {
  let value = explicit ?? (env.DSH_HOME?.trim() ? env.DSH_HOME : join(userHome, '.dsh'));
  if (value === '~') value = userHome;
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = join(userHome, value.slice(2));
  return resolve(value);
}

function readDocument(path, { literalProfile = false } = {}) {
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024
    || !literalProfile && (stat.mode & 0o022) || typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('Provider configuration must be a current-user regular file without group/world write access');
  }
  return readFileSync(path, 'utf8');
}

function yamlObject(text) {
  if (text === undefined) return {};
  // Never put a parser's source excerpts (possibly credentials) in diagnostics.
  try {
    const doc = parseDocument(text, { customTags: [] });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    const value = doc.toJS({ maxAliasCount: 100 });
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new Error('Cannot parse provider settings; inspect the source settings document locally'); }
}

function referenceNames(value, names) {
  if (Array.isArray(value)) { value.forEach(item => referenceNames(item, names)); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'apiKeyEnv' && typeof nested === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(nested)) names.add(nested);
    else referenceNames(nested, names);
  }
}

function mergeSettings(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) continue;
    result[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeSettings(result[key] && typeof result[key] === 'object' ? result[key] : {}, value) : value;
  }
  return result;
}

function profileProviders(source) {
  const path = join(source, 'profiles/web/cordis.patch.yml');
  // DSH itself may create profile patches as 0664. They are parsed as inert
  // provider data below, never executed; do not reject the product's own file.
  const text = readDocument(path, { literalProfile: true });
  if (text === undefined) return { settings: {}, skipped: false };
  // Do not evaluate !!js/config code from another profile. Ordinary literal
  // provider rows are data; arbitrary user plugins are never installed here.
  try {
    const doc = parseDocument(text, { customTags: [] });
    if (doc.errors.length || doc.warnings.length) return { settings: {}, skipped: true };
    const settings = {};
    const visit = rows => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        if (row.insert) visit(row.insert);
        const ns = namespaces.find(name => row.id === name || row.name === '@deepseek-ai/dsh-' + name);
        if (ns && row.config && typeof row.config === 'object' && !Array.isArray(row.config)) settings[ns] = row.config;
      }
    };
    visit(doc.toJS({ maxAliasCount: 100 }));
    return { settings, skipped: false };
  } catch { return { settings: {}, skipped: true }; }
}

function extractInlineKeys(settings, fallback) {
  const routes = [settings['llm-deepseek'], settings['web-search-deepseek'],
    ...Object.values(settings['llm-pi-ai']?.providers ?? {})];
  let index = 0;
  for (const route of routes) {
    if (!route || typeof route !== 'object') continue;
    if (typeof route.apiKey === 'string' && route.apiKey.length) {
      const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(route.apiKeyEnv ?? '') ? route.apiKeyEnv : 'CLAWSPINE_INHERITED_PROVIDER_' + (++index) + '_API_KEY';
      fallback[name] = route.apiKey;
      route.apiKeyEnv = name;
    }
    delete route.apiKey;
  }
}

/**
 * Inherit provider configuration only. Settings are a run-local seed; managed
 * credentials stay in DSH's native shared store (cross-process lock/refresh).
 * No sessions, Web auth, workspace state, arbitrary profile code or OAuth copy.
 * The returned environment is secret-bearing: pass ONLY to the final DSH child,
 * never to build/container commands or run.json. Only summary is log-safe.
 */
export function prepareProviderInheritance({ targetDshHome, sourceDshHome, env = process.env, enabled = true, legacyCredentialFile } = {}) {
  const source = providerDshHome(sourceDshHome, env);
  const target = resolve(targetDshHome);
  if (target === source) throw new Error('Provider inheritance requires a distinct isolated DSH home');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const selected = {};
  const profile = enabled ? profileProviders(source) : { settings: {}, skipped: false };
  if (enabled) {
    const settings = yamlObject(readDocument(join(source, 'settings.yaml')));
    for (const ns of namespaces) {
      const section = settings[ns] && typeof settings[ns] === 'object' && !Array.isArray(settings[ns]) ? settings[ns] : {};
      if (profile.settings[ns] || Object.keys(section).length) selected[ns] = mergeSettings(profile.settings[ns] ?? {}, section);
    }
  }
  const inlineKeys = {};
  extractInlineKeys(selected, inlineKeys);
  const settingsPath = join(target, 'settings.yaml');
  const existing = yamlObject(readDocument(settingsPath));
  const merged = { ...selected, ...existing }; // Existing instance choices always win.
  if (!existsSync(settingsPath) && Object.keys(merged).length) {
    writeFileSync(settingsPath, JSON.stringify(merged, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  const variableNames = new Set(standardVariables);
  referenceNames(merged, variableNames);
  const providerEnvironment = Object.fromEntries([...variableNames]
    .filter(name => typeof env[name] === 'string' && env[name].length > 0).map(name => [name, env[name]]));
  const fallback = {};
  if (enabled) {
    const sourceDotenv = readDocument(join(source, '.env'));
    const values = sourceDotenv === undefined ? {} : parseEnv(sourceDotenv);
    for (const name of variableNames) if (values[name]?.length) fallback[name] = values[name];
    Object.assign(fallback, inlineKeys);
    // Compatibility with the earlier ClawSpine key setup. Keep it at user-env
    // fallback priority, below native managed credentials and project .env.
    const legacy = legacyCredentialFile ?? credentialPath(env);
    if (!providerEnvironment.DEEPSEEK_API_KEY && !fallback.DEEPSEEK_API_KEY && existsSync(legacy)) fallback.DEEPSEEK_API_KEY = readCredential(legacy);
    if (!existsSync(join(target, '.env')) && Object.keys(fallback).length) {
      const contents = Object.entries(fallback).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join('\n') + '\n';
      writeFileSync(join(target, '.env'), contents, { flag: 'wx', mode: 0o600 });
    }
  }
  const credentialStore = join(source, '.credentials.yaml');
  return {
    patch: enabled ? '- ' + JSON.stringify({ id: 'credentials', config: { path: credentialStore } }) + '\n' : '',
    environment: providerEnvironment,
    summary: { enabled, sourceDshHome: enabled ? source : undefined,
      settingsNamespaces: Object.keys(selected), inheritedEnvironmentNames: Object.keys(providerEnvironment),
      sourceProfile: 'web', literalProfileProviderNamespaces: Object.keys(profile.settings), profileExpressionsSkipped: profile.skipped,
      fallbackEnvironmentNames: Object.keys(fallback), credentialStore: enabled ? credentialStore : undefined,
      credentialsMode: enabled ? 'native-shared-store' : 'isolated', settingsMode: 'provider-only-run-local-seed',
      sessionsShared: false, webAuthenticationShared: false, credentialValuesLogged: false },
  };
}
