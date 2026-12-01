/** Model choice is independent of robot control mode and worker placement. */
export const DEFAULT_NATIVE_MODEL = Object.freeze({ provider: 'codex', model: 'gpt-6-astra' });

export function nativeModelSelection(cfg = {}) {
  const provider = cfg.modelProvider ?? DEFAULT_NATIVE_MODEL.provider;
  const model = cfg.model ?? (provider === 'deepseek-official' ? 'deepseek-flash' : DEFAULT_NATIVE_MODEL.model);
  if (![provider, model].every(value => typeof value === 'string' && /^[\w./:-]+$/.test(value))) throw new Error('Invalid native provider/model identifier');
  return { provider, model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : provider === 'codex' ? { reasoningEffort: 'high' } : {}) };
}

export function nativeModelRows(selection, baseURL) {
  const rows = [{ id: 'agent-default-model', config: { provider: selection.provider, model: selection.model } }];
  if (selection.provider === 'deepseek-official') rows.unshift({ id: 'llm-deepseek', disabled: false, config: {
    apiKeyEnv: 'DEEPSEEK_API_KEY', ...(baseURL ? { baseURL } : {}),
    thinking: 'disabled', reasoningEffort: 'off', maxTokens: 8192,
    streamIdleTimeoutMs: 30000, filesApiTimeoutMs: 1500,
    retryPolicy: { mode: 'normal', maxRetries: 0 },
    // The pinned alpha's built-in catalogue predates this officially verified
    // alias. Declare the selected route, not a substitute model or hidden HR.
    ...(selection.model === 'deepseek-flash' ? { models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash',
      contextWindow: 1000000, inputModalities: ['text', 'image'] }] } : {}),
  } });
  return rows;
}
