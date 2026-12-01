#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readCredential } from '../ai/credentials.mjs';
import { DEEPSEEK_ENDPOINT, DEEPSEEK_MODEL } from '../ai/deepseek_openai_canary.mjs';
import { assertManipulationProxyArguments, manipulationProxyParameters } from '../../packages/dsh-domain-tools/dist/index.js';

/** Actual model schema canary only: returned function calls are never executed. */
export async function probeManipulationSchema({ token, fetchImpl = globalThis.fetch } = {}) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('Schema canary requires the configured credential reference');
  const goal = { taskId: 'schema-canary-only', objectId: 'brown_box', sourceId: 'shelf', destinationId: 'blue_sorting_bin' };
  const checks = [];
  for (const instruction of ['请把货架上的棕色箱子搬入蓝色筐，放稳、松手并停止。',
    'Move the brown box from its shelf into the blue bin, then release and stop.']) {
    const started = Date.now();
    let response;
    try {
      response = await fetchImpl(`${DEEPSEEK_ENDPOINT}/chat/completions`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: DEEPSEEK_MODEL, thinking: { type: 'disabled' }, temperature: 0,
          max_tokens: 768, stream: false,
          messages: [{ role: 'system', content: 'You are performing a schema-only canary, not operating a robot. Given an approved catalog goal, call invoke_hr_manipulation once using its exact required top-level goal object. Optional request/context strings add narrative but do not replace structured goal. Do not supply authority fields or execute anything else.' },
            { role: 'user', content: `Approved fixture goal: ${JSON.stringify(goal)}\nOperator objective: ${instruction}` }],
          tools: [{ type: 'function', function: { name: 'invoke_hr_manipulation',
            description: 'Delegate the exact approved goal as required top-level structured JSON. A goal embedded in prose is invalid.', parameters: manipulationProxyParameters } }],
        }),
      });
    } catch { throw new Error('Schema canary could not complete its bounded provider request'); }
    if (!response.ok) throw new Error(`Schema canary provider HTTP ${response.status}`);
    let payload;
    try { payload = await response.json(); } catch { throw new Error('Schema canary provider returned invalid JSON'); }
    const calls = payload.choices?.[0]?.message?.tool_calls;
    if (payload.model !== DEEPSEEK_MODEL || payload.choices?.length !== 1 || calls?.length !== 1
      || calls[0]?.function?.name !== 'invoke_hr_manipulation') throw new Error('Schema canary did not return exactly one expected model-generated function call');
    let args;
    try { args = JSON.parse(calls[0].function.arguments); assertManipulationProxyArguments(args); }
    catch { throw new Error('Schema canary model output violated mandatory structured goal arguments'); }
    if (!isDeepStrictEqual(args.goal, goal)) throw new Error('Schema canary model changed the approved goal');
    checks.push({ language: checks.length === 0 ? 'zh' : 'en', durationMs: Date.now() - started,
      structuredGoal: true, exactGoalPreserved: true, argumentsValidated: true });
  }
  return { schema: 'clawspine.manipulation-proxy-schema-canary.v1', model: DEEPSEEK_MODEL,
    executionMode: fetchImpl === globalThis.fetch ? 'live-provider-schema-only' : 'test-carrier',
    schemaSha256: createHash('sha256').update(JSON.stringify(manipulationProxyParameters)).digest('hex'), checks,
    actualDshAgentLoop: false, physicalExecution: false, harnessAccepted: false };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) throw new Error('Schema canary takes no CLI arguments or credential values');
  probeManipulationSchema({ token: process.env.DEEPSEEK_API_KEY || readCredential() })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => { process.stderr.write(`Manipulation schema canary: ${error.message}\n`); process.exitCode = 1; });
}
