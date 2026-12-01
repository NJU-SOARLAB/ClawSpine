import { copyFileSync, constants, mkdirSync, readFileSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { makeSubscriptionLoginOverlay, subscriptionUltraCompatibilityRow } from '../ai/subscription-provider.mjs';
import { nativeModelSelection, nativeModelRows } from './model-selection.mjs';

export function nativeRsiPatch({ runDir, workspace, backendPort, actorTokenFile, robotId = 'g1-sim', defaultSessionId, simulationLifecycle, settingsPath, selection = nativeModelSelection(), modelBaseURL, instructionsPath = 'ROBOT_CONTEXT.md' }) {
  const rows = [
    // Preserve native selectable providers and search. Missing keys are handled
    // by DSH's ordinary Models settings, not by removing the provider route.
    { id: 'llm-deepseek', disabled: false },
    { id: 'web-search-deepseek', disabled: false },
    ...nativeModelRows(selection, modelBaseURL),
    { id: 'tools', config: { mode: 'both' } },
    { insert: [
      ...(selection.provider === 'codex' ? [subscriptionUltraCompatibilityRow()] : []),
      { id: 'clawspine-native-robot', name: '@clawspine/dsh-runtime/native', config: {
        robotId, workspace, defaultSessionId, instructionsPath, environment: 'simulation', simulationLifecycle, settingsPath,
      } },
      { id: 'clawspine-native-sim', name: '@clawspine/platform-g1-arena-dsh/native', config: {
        robotId, baseURL: 'http://127.0.0.1:' + backendPort, tokenFile: actorTokenFile,
        claimsDir: join(runDir, 'state/claims'), episodeTimeoutMs: 120000,
      } },
      { id: 'clawspine-basic-skills', name: join(workspace, 'basic-skills/plugin.mjs') },
      { id: 'clawspine-dsh-ui', name: '@clawspine/dsh-ui' },
      { id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' },
    ] },
  ];
  // JSON flow entries form one YAML list; no second root document or HR role map.
  return (selection.provider === 'codex' ? makeSubscriptionLoginOverlay() : '') + rows.map(row => '- ' + JSON.stringify(row)).join('\n') + '\n';
}

/** Source/API orientation only: no grasp solver, task script or hidden evaluator. */
export function prepareNativeWorkspace(mainRepo, playground, workspace, profileDir, deployment = {}) {
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const sources = [
    [join(mainRepo, 'scripts/rsi/context/ROBOT_CONTEXT.md'), 'ROBOT_CONTEXT.md'],
    [join(mainRepo, 'scripts/rsi/context/RULES_TO_MODULE.md'), 'skills/rules-to-module/SKILL.md'],
    [join(mainRepo, 'scripts/rsi/context/module-example.mjs'), 'examples/module-example.mjs'],
    [join(mainRepo, 'scripts/rsi/context/reflex-example.py'), 'examples/reflex-example.py'],
    [join(mainRepo, 'packages/dsh-runtime/src/native.ts'), 'source/clawspine-native.ts'],
    [join(playground, 'tools/vla_isaac/vla_isaac/whole_body.py'), 'source/whole_body.py'],
    [join(playground, 'tools/vla_isaac/vla_isaac/reflex_registry.py'), 'source/reflex_registry.py'],
    [join(mainRepo, 'basic-skills/AGENT_README.md'), 'basic-skills/README.md'],
    ...['catalog.json', 'plugin.mjs', 'sonic/SKILL.md', 'pi05/SKILL.md'].map(file =>
      [join(mainRepo, 'basic-skills', file), join('basic-skills', file)]),
  ];
  for (const [source, relative] of sources) {
    const target = join(workspace, relative);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (!existsSync(target)) copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
  // Runtime bindings belong to the current launch, even when preserving model modules.
  writeFileSync(join(workspace, 'basic-skills/deployment.json'), JSON.stringify({
    controller: deployment.controller ?? 'homie_v2',
    sonic: { configured: deployment.controller === 'sonic' },
    pi05: { endpoint: deployment.pi05Endpoint ?? null },
  }, null, 2) + '\n', { mode: 0o600 });
  // Let ordinary .mjs modules resolve the same installed Cordis/DSH packages.
  if (!existsSync(join(workspace, 'node_modules'))) symlinkSync(resolve(profileDir, 'node_modules'), join(workspace, 'node_modules'), 'dir');
}

export function nativeRobotReady(telemetry, robotId) {
  return telemetry?.telemetryAvailable === true && telemetry.snapshot?.robotId === robotId
    && telemetry.snapshot.synchronized === true && telemetry.snapshot.safety?.state === 'ACTIVE';
}
