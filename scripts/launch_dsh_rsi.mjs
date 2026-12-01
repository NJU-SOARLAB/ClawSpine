#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSimOptions, launchSim } from './launch_dsh_sim.mjs';
import { createNativeRobotSession } from './rsi/native-session.mjs';
import { writePrivateJson } from './arena/launch-support.mjs';
import { printBrowserEntries } from './dsh/web-network.mjs';
import { openDashboard } from './dsh/open-dashboard.mjs';

const main = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export function rsiOptions(argv) {
  const defaults = argv.includes('--scene-config') || argv.includes('--scene-usd') ? [] : [
    ['--scene-config', resolve(main, 'playground/tools/vla_isaac/scenes/galileo-single-box.json')],
    ['--scene-id', 'galileo-single-box'], ['--spawn', '0,0.18,-0.78,0'],
    ['--observer-eye', '-0.5,-4,1.5'], ['--observer-target', '0.2,-0.7,0'],
  ].flatMap(pair => argv.includes(pair[0]) ? [] : pair);
  if (argv.includes('--agent-mode') || argv.includes('--control-mode')) throw new Error('This entry point is the native whole-body RSI environment');
  return parseSimOptions([...defaults, ...argv,
    ...(argv.includes('--web-access') ? [] : ['--web-access', 'lan']),
    ...(argv.includes('--whole-body-config') ? [] : ['--whole-body-config', join(main, 'scripts/rsi/context/controller-defaults.json')]),
    '--agent-mode', 'native', '--control-mode', 'whole_body']);
}

export async function launchRsi(cfg, hooks = {}) {
  return launchSim(cfg, { onReady: async ({ state, signal, setSessionId }) => {
    const session = await createNativeRobotSession({ launchUrl: state.webUrl, workspace: state.workspace, sessionId: state.nativeDefaultSessionId, selection: state.modelSelection });
    setSessionId(session.sessionId);
    writePrivateJson(join(state.runDir, 'native-session.json'), session, true);
    const ready = { ...state, sessionId: session.sessionId };
    console.log('[ClawSpine RSI] Native session and robot Dashboard ready on port ' + cfg.port + '.');
    printBrowserEntries(state.browserEntries);
    const browserOpen = await openDashboard(state.browserEntries, { mode: cfg.browserOpen });
    writePrivateJson(join(state.runDir, 'browser-open.json'), browserOpen, true);
    if (hooks.onReady) return hooks.onReady({ state: ready, signal });
    // Interactive use stays available until the launcher's signal is aborted.
    await new Promise(resolveWait => { signal.addEventListener('abort', resolveWait, { once: true }); if (signal.aborted) resolveWait(); });
  } });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(`Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
  [--skip-build] [--prepare-only] [--web-access lan|local] [--trusted-host HOST[:PORT]]
  [--open|--no-open] [--settings-file DEDICATED_DIRECTORY/native.json]
  [--provider-dsh-home DSH_HOME] [--no-inherit-providers] [scene launcher options]
  [--model-provider deepseek-official --model deepseek-flash]
  [--controller homie_v2|sonic --sonic-model-dir DEPLOY_DIRECTORY]
  [--pi05-endpoint http://127.0.0.1:8115]
Default: native GPT-6, port 8889, LAN/Tailscale Web UI, Galileo single box, headless Isaac, no VLA.
The basic-skills directory describes optional SONIC and π0.5 interfaces and actual availability.
Opens the authenticated native Dashboard automatically in a local graphical desktop;
headless/SSH prints browser URLs instead. --open forces opening; --no-open suppresses it.
Body and simulation restart control stay on 127.0.0.1. DSH knows this is simulation
and may restart the owned scene while keeping its native Session.
Settings → Plugin Settings → ClawSpine configures observations, restart, async physics,
rendering and sensor archives; privileged scene information and dense archives default off.
Provider settings/keys inherit from the invoking DSH_HOME, or ~/.dsh by default.
--provider-dsh-home chooses another source; --no-inherit-providers disables home inheritance.
Native managed keys share their source store; sessions and Web authentication remain isolated.
--web-access local limits Web UI to this host. This launcher does not submit a task.`);
  else launchRsi(rsiOptions(process.argv.slice(2))).catch(error => { console.error(String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-url]')); process.exitCode = 1; });
}
