/** Benchmark composition data: one intrinsic model per native DSH instance. */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const TOKEN_PLAN = Object.freeze({ provider: 'bailian-token-plan', baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'BAILIAN_TOKEN_KEY' });
export const NAVIGATION_MODELS = Object.freeze(['qwen3.8-flash', 'deepseek-v4.1-flash', 'deepseek-flash']);
export const DEEPSEEK_DIRECT = Object.freeze({ provider: 'deepseek-direct', baseURL: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' });
export function navigationRoute(model, declared) {
  const route = declared ?? (model === 'deepseek-flash' ? DEEPSEEK_DIRECT : TOKEN_PLAN);
  if (!route || !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(route.provider ?? '') || !/^[A-Z][A-Z0-9_]*$/.test(route.apiKeyEnv ?? '')) throw new Error('INVALID_NAVIGATION_ROUTE');
  const url = new URL(route.baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Credential-free provider endpoint required');
  return { provider: route.provider, baseURL: route.baseURL.replace(/\/$/, ''), apiKeyEnv: route.apiKeyEnv };
}
export const COMMON_GENERATION = Object.freeze({ temperature: 0, enable_thinking: false, reasoningEffort: 'off', maxTokens: 8192, toolChoice: 'auto' });
export const SONIC_NAVIGATION_CONFIG = join(here, 'controllers/sonic-practical-v1.json');

export function navigationModelRows({ model, memoryConfig, baseURL, compactionBaseURL, providerRoute, auditPath, extraPlugins = [], contextPolicy }) {
  if (!NAVIGATION_MODELS.includes(model)) throw new Error('Unknown navigation experiment model');
  const route = navigationRoute(model, providerRoute);
  baseURL ??= route.baseURL;
  const url = new URL(baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Credential-free provider endpoint required');
  if (memoryConfig && memoryConfig.instance_model !== model) throw new Error('Memory and instance must share one model');
  const provider = { api: 'openai-completions', apiKeyEnv: route.apiKeyEnv, displayName: route.provider, baseURL,
    reasoning: 'off', timeoutMs: 90000, streamIdleTimeoutMs: 45000, retryPolicy: { mode: 'normal', maxRetries: 0 },
    compat: { thinkingFormat: 'qwen', supportsReasoningEffort: false, supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens', supportsStrictMode: false },
    models: [{ id: model, name: model, input: ['text', 'image'], contextWindow: 262144, maxTokens: COMMON_GENERATION.maxTokens,
      reasoningEfforts: { off: null, low: 'low' } }],
  };
  const providers = {[route.provider]: provider};
  const compactionProvider = route.provider + '.compaction';
  if (contextPolicy) {
    const endpoint = new URL(compactionBaseURL ?? baseURL);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Credential-free compaction endpoint required');
    providers[compactionProvider] = {...provider, baseURL: compactionBaseURL ?? baseURL,
      displayName: route.provider + ' compaction',
      models: provider.models.map(row => ({...row, maxTokens: contextPolicy.summary_tokens ?? 4096}))};
  }
  return [
    { id: 'tools', config: { mode: 'both' } },
    { id: 'llm-deepseek', disabled: true },
    { id: 'web-search-deepseek', disabled: true },
    // Titles add an irrelevant model call; keep deterministic native fallback.
    { id: 'session-title-llm', disabled: true },
    { id: 'session-telemetry-otel', disabled: true },
    ...(contextPolicy ? [{id:'compaction-basic',config:{auto:true,thresholdRatio:contextPolicy.threshold_ratio??.23,
      retainRatio:contextPolicy.retain_ratio??.08,maxTokens:contextPolicy.summary_tokens??4096,
      summarizationProvider:compactionProvider,summarizationModel:model}}] : []),
    { id: 'llm-pi-ai', disabled: false, config: { providers } },
    { id: 'agent-default-model', config: { provider: route.provider, model } },
    { insert: [
      { id: 'navigation-generation-settings', name: join(here, 'generation-settings.mjs'), config: { temperature: 0, reasoningEffort: 'off', maxTokens: COMMON_GENERATION.maxTokens, ...(auditPath ? { auditPath } : {}) } },
      ...(memoryConfig ? [{ id: 'clawspine-navigation-memory', name: join(here, 'memory-plugin.mjs'), config: memoryConfig }] : []),
      ...extraPlugins,
    ] },
  ];
}

export function writeNavigationProfile({ directory, model, memoryConfig, auditPath, baseURL, compactionBaseURL, providerRoute, extraPlugins, contextPolicy, promptFile = join(here, 'prompts/B0.md'), navigationConfigFile = SONIC_NAVIGATION_CONFIG }) {
  const route = navigationRoute(model, providerRoute);
  const target = resolve(directory); mkdirSync(target, { recursive: true, mode: 0o700 });
  const patchPath = join(target, 'navigation.patch.yml');
  const patch = navigationModelRows({ model, memoryConfig, auditPath, baseURL, compactionBaseURL, providerRoute: route, extraPlugins, contextPolicy }).map(row => '- ' + JSON.stringify(row)).join('\n') + '\n';
  const settingsPath = join(target, 'native-settings.json');
  const settings = { privilegedInfo: false, observations: { rgb: true, depth: true, thirdPerson: false, joints: true, odometry: true, contacts: true }, allowSimulationRestart: false, asyncSimulation: true };
  writeFileSync(patchPath, patch, { mode: 0o600, flag: 'wx' });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const prompt = readFileSync(promptFile);
  const navigationConfigBytes = readFileSync(navigationConfigFile);
  const navigationConfigPath = join(target, 'navigation-config.json');
  writeFileSync(navigationConfigPath, navigationConfigBytes, { mode: 0o600, flag: 'wx' });
  const navigationConfig = { source: resolve(navigationConfigFile), path: navigationConfigPath,
    sha256: createHash('sha256').update(navigationConfigBytes).digest('hex'), parameters: JSON.parse(navigationConfigBytes.toString('utf8')) };
  const result = { schema_version: 1, selection: { provider: route.provider, model, reasoningEffort: 'off' }, generation: COMMON_GENERATION,
    patchPath, patchSha256: createHash('sha256').update(patch).digest('hex'), settingsPath, promptFile: resolve(promptFile), promptSha256: createHash('sha256').update(prompt).digest('hex'), promptBytes: prompt.length, promptChars: Array.from(prompt.toString('utf8')).length,
    credentialEnvironmentNames: [route.apiKeyEnv], providerInheritance: false, navigationConfig,
    launcherArgs: ['--agent-mode','native','--control-mode','whole_body','--model-provider',route.provider,'--model',model,'--reasoning-effort','off','--native-extra-patch',patchPath,'--instructions-file',resolve(promptFile),'--settings-file',settingsPath,'--navigation-config',navigationConfigPath,'--dsh-credential-env',route.apiKeyEnv,'--no-inherit-providers','--web-access','local','--no-open'] };
  writeFileSync(join(target, 'profile-manifest.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  return result;
}
