/** Native request-header settings, applied before the loop freezes its input. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
export const name = 'navigation-generation-settings';
// Explicit root provider is installed by this deployment; declare access so
// Cordis can trace services through the agent Context proxy.
export const inject = ['llm', 'compaction', 'tokenMeter'];
export function apply(ctx, config = {}) {
  if (config.auditPath) mkdirSync(dirname(config.auditPath), { recursive: true, mode: 0o700 });
  // Native compaction is a direct, hand-built LLM call and does not pass
  // agent/request. Apply explicit same-instance off settings at that SDK seam.
  ctx.on('llm/stream', async function* (options, next) {
    if (options.purpose === 'compaction') {
      if (Object.isFrozen(options)) throw new Error('COMPACTION_OPTIONS_FROZEN');
      options.temperature = config.temperature ?? 0;
      options.reasoningEffort = config.reasoningEffort ?? 'off';
      if (config.auditPath) appendFileSync(config.auditPath, JSON.stringify({at:new Date().toISOString(),event:'native-compaction-config',session_id:options.sessionId,provider:options.provider,model:options.model,purpose:options.purpose,temperature:options.temperature,reasoningEffort:options.reasoningEffort,maxTokens:options.maxTokens})+'\n', {mode:0o600});
    }
    yield* next();
  }, { prepend:true });
  // Let the pinned SDK own pressure failure semantics and bounded overflow
  // retries. A non-shrinking speculative summary must not terminate the turn.
  ctx.on('agent/pre-step', async ({agent}, next) => {
    const policy=ctx.compaction.config;
    if (policy.auto !== true || policy.thresholdRatio !== 0.125 || policy.retainTokens !== 4096)
      throw new Error('EFFECTIVE_NATIVE_COMPACTION_POLICY_MISMATCH');
    if(config.auditPath) appendFileSync(config.auditPath,JSON.stringify({event:'native-compaction-policy',session_id:agent.session.id,
      policy:{auto:policy.auto,thresholdRatio:policy.thresholdRatio,retainTokens:policy.retainTokens},
      before_tokens:ctx.tokenMeter.measure(agent.session).totalTokens})+'\n',{mode:0o600});
    return next();
  }, {prepend:true});
  ctx.on('agent/request', async (payload, next) => {
    const base = await next();
    const effective = { ...base, temperature: config.temperature ?? 0, reasoningEffort: config.reasoningEffort ?? 'off', maxTokens: config.maxTokens ?? 8192 };
    const metadata = Object.fromEntries(['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens'].filter(key => effective[key] !== undefined).map(key => [key, effective[key]]));
    if (config.auditPath) appendFileSync(config.auditPath, JSON.stringify({ at: new Date().toISOString(), event: 'native-request-config', session_id: payload.agent?.session?.id ?? null, turn: payload.turn, step: payload.step, ...metadata }) + '\n', { mode: 0o600 });
    return effective;
  }, { prepend: true });
}
