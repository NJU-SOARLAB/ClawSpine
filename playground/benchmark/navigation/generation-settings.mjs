/** Native request-header settings, applied before the loop freezes its input. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
export const name = 'navigation-generation-settings';
export const inject = ['llm'];
export function apply(ctx, config = {}) {
  if (config.auditPath) mkdirSync(dirname(config.auditPath), { recursive: true, mode: 0o700 });
  ctx.on('agent/request', async (payload, next) => {
    const base = await next();
    const effective = { ...base, temperature: config.temperature ?? 0, reasoningEffort: config.reasoningEffort ?? 'off', maxTokens: config.maxTokens ?? 8192 };
    const metadata = Object.fromEntries(['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens'].filter(key => effective[key] !== undefined).map(key => [key, effective[key]]));
    if (config.auditPath) appendFileSync(config.auditPath, JSON.stringify({ at: new Date().toISOString(), event: 'native-request-config', session_id: payload.agent?.session?.id ?? null, turn: payload.turn, step: payload.step, ...metadata }) + '\n', { mode: 0o600 });
    return effective;
  }, { prepend: true });
}
