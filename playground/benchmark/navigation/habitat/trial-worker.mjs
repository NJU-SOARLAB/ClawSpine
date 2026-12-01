/** Scheduler-only process lifecycle for one sealed native Habitat trial. */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { HabitatClient } from './plugin.mjs';
import { writeNavigationProfile, navigationRoute } from '../model-profile.mjs';
import { createNativeRobotSession } from '../../../../scripts/rsi/native-session.mjs';
import { connectArenaDsh } from '../../../../scripts/arena/dsh-client.mjs';
import { dshWebUrlFromOutput, redactDshWebTokens } from '../../../../scripts/dsh/web-auth.mjs';
import { dispatchNativeTrial, sha256, validateLaunch } from './native-trial.mjs';
import {candidatePlugins} from '../candidate-plugins.mjs';
import { createTrialProxy } from './trial-proxy.mjs';
import { memoryGatewayArguments } from './memory-runtime.mjs';
import { recoverFinalizedTimeout, verifyModelBinding } from './timeout-finalization.mjs';

const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../../../..');
const save = (path, data) => {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); renameSync(temporary, path);
};
let ownedProcessGroup = false;
async function stop(child, grace = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.sharedGroup ? child.kill('SIGTERM') : process.kill(-child.pid, 'SIGTERM'); } catch {}
  await Promise.race([new Promise(r => child.once('exit', r)), delay(grace)]);
  if (child.exitCode === null && child.signalCode === null) try { child.sharedGroup ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {}
  await Promise.race([new Promise(r => child.once('exit', r)), delay(1000)]);
}
function start(command, args, options = {}) {
  const child = spawn(command, args, { detached: !ownedProcessGroup, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  child.sharedGroup = ownedProcessGroup;
  child.captured = '';
  child.stdout.on('data', b => { child.captured = (child.captured + b).slice(-32000); });
  child.stderr.on('data', b => { child.captured = (child.captured + b).slice(-32000); });
  child.on('error', error => { child.startError = error.code ?? 'PROCESS_START_ERROR'; });
  return child;
}
async function command(command, args, signal) {
  const child = start(command, args);
  const abort = () => { void stop(child); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      child.once('error', () => reject(new Error('BOOTSTRAP_PROCESS_FAILED')));
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('BOOTSTRAP_COMMAND_FAILED')));
      if (signal?.aborted) abort();
    });
  } finally { signal?.removeEventListener('abort', abort); }
}

export async function runWorker(args, lifecycle = {}) {
  if (args.length !== 2) throw new Error('Usage: native-trial.mjs PRIVATE_TRIAL_JSON PRIVATE_OUTPUT_DIR');
  process.umask(0o077);
  ownedProcessGroup = lifecycle.ownedProcessGroup === true;
  const configPath = resolve(args[0]), out = resolve(args[1]), instance = join(out, 'instance'), trial = JSON.parse(readFileSync(configPath));
  const { totalMs } = (lifecycle.validateLaunch ?? validateLaunch)(trial);
  if (existsSync(out)) throw new Error('TRIAL_OUTPUT_MUST_BE_NEW');
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  mkdirSync(out, { mode: 0o700 });
  const hard = new AbortController(), children = [];
  let admin, client, session, capture, setup, result, receipt = { trial_id: trial.trial_id, unit_id: trial.unit_id,
    candidate_id: trial.candidate_id, model: trial.model, attempt: trial.attempt, suite: trial.suite,
    scored: trial.scored, status: 'infra_failure', admitted: false, released: false,
    started_at: new Date().toISOString(), job_id: process.env.NAVIGATION_SCHEDULER_JOB_ID,
    configuration_sha256: trial.configuration_sha256 };
  save(join(out, 'receipt.private.json'), receipt);
  const onSignal = () => hard.abort(new Error('OUTER_STOP'));
  process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
  const timer = setTimeout(onSignal, totalMs - trial.cleanup_seconds * 1000);
  const hardKill = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) try { child.sharedGroup ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {}
    process.exit(124);
  }, totalMs);
  try {
    const startup = AbortSignal.any([hard.signal, AbortSignal.timeout(trial.startup_seconds * 1000)]);
    await command(process.env.HABITAT_PYTHON, [lifecycle.setupScript ?? join(here, 'trial_setup.py'), configPath, instance], startup);
    setup = JSON.parse(readFileSync(join(instance, 'setup.json')));
    const instructions = readFileSync(setup.prompt_path, 'utf8');
    if (sha256(instructions) !== setup.prompt_sha256) throw new Error('CANDIDATE_PROMPT_CHANGED');
    const credential = 'nav-trial-' + randomBytes(24).toString('hex');
    const modelRoute = navigationRoute(trial.model, trial.model_route);
    receipt.provider = modelRoute.provider;
    capture = await createTrialProxy({ model: trial.model, credential, instructions, providerRoute: modelRoute,
      compaction: trial.context_policy ? {maxTokens: trial.context_policy.summary_tokens ?? 4096} : undefined,
      upstreamKey: process.env[modelRoute.apiKeyEnv], maxRequests: lifecycle.maxModelCalls, onReceipt: () => {
        if (capture) save(join(out, 'generation-wire.private.json'), capture.wire);
      }, onInputError: () => {
        if (capture) save(join(out, 'generation-input-errors.private.json'),capture.inputErrors);
      }, onRejection: () => {
        if (capture) save(join(out, 'generation-local-rejections.private.json'),capture.rejections);
      } });
    const profile = writeNavigationProfile({ directory: join(out, 'profile-build'), model: trial.model, providerRoute: modelRoute,
      contextPolicy: trial.context_policy,
      baseURL: capture.baseURL, compactionBaseURL: capture.compactionBaseURL,
      promptFile: setup.prompt_path, auditPath: '/workspace/native-request-config.jsonl', extraPlugins: [
        { id: 'habitat-memory', name: join(here, 'memory-remote-plugin.mjs'), config: { socketPath: '/bridge/memory.sock', model: trial.model, unitId: trial.unit_id } },
        { id: 'habitat-navigation', name: join(here, 'plugin.mjs'), config: { socketPath: '/bridge/body.sock',
          unitId: trial.unit_id, actions: setup.actions, enablePublicGoal: true, enableEstimatedPose: true,
          enableMemoryIngest: true, wallSeconds: trial.wall_seconds, timeoutMs: 30000 } },
        ...candidatePlugins(join(setup.jail,'public/candidate'),trial.candidate_manifest),
      ] });
    const patch = readFileSync(profile.patchPath, 'utf8').replaceAll(repo, '/public/source').replaceAll(modelRoute.apiKeyEnv, 'NAVIGATION_GATEWAY_TOKEN');
    writeFileSync(join(setup.jail, 'profile/navigation.patch.yml'), patch, { mode: 0o644 });
    chmodSync(join(setup.jail, 'profile/navigation.patch.yml'), 0o644); // umask 077; the actor must read this public patch.
    const policyPath = join(out, 'policy.private.json');
    save(policyPath, { jail: setup.jail, uid: setup.uid, gid: setup.uid, cwd: '/workspace', receipt: '/workspace/guard.json',
      environment: { NAVIGATION_GATEWAY_TOKEN: credential } });
    const guard = [setup.guard, '--policy', policyPath, '--', '/bin/node', '/public/source/node_modules/@deepseek-ai/dsh/lib/bin.js'];
    const bodyProcess = start(process.env.HABITAT_PYTHON, [join(here, 'backend.py'), '--private-config', join(instance, 'body-config.json')],
      { env: { ...process.env, PYTHONPATH: process.env.HABITAT_EXTRA_PYTHONPATH } }); children.push(bodyProcess);
    const memoryProcess = start(process.env.MEMORY_PYTHON, memoryGatewayArguments(join(instance, 'memory-config.json')),
      { env: { ...process.env, PYTHONPATH: process.env.MEMORY_EXTRA_PYTHONPATH, YOLO_CONFIG_DIR: join(out, 'yolo'), MPLCONFIGDIR: join(out, 'matplotlib') } }); children.push(memoryProcess);
    while (!existsSync(join(setup.jail, 'bridge/body.sock')) || !existsSync(join(setup.jail, 'bridge/memory.sock'))) {
      startup.throwIfAborted();
      if (children.some(c => c.startError || c.exitCode !== null || c.signalCode !== null)) throw new Error('PRIVATE_SERVICE_START_FAILED');
      await delay(250, undefined, { signal: startup });
    }
    admin = new HabitatClient({ socketPath: join(instance, 'admin.sock') });
    const body = new HabitatClient({ socketPath: join(setup.jail, 'bridge/body.sock') });
    await command(process.env.HABITAT_PYTHON, [...guard, '--profile', 'navigation', '--from-default-profile', 'web', '--dump-config'], startup);
    const server = http.createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port; await new Promise(r => server.close(r));
    const dsh = start(process.env.HABITAT_PYTHON, [...guard, '--profile', 'navigation', '--patch', '/profile/navigation.patch.yml', '--port', String(port), '--no-open']); children.push(dsh);
    let url;
    while (!(url = dshWebUrlFromOutput(dsh.captured))) {
      startup.throwIfAborted();
      if (dsh.startError || dsh.exitCode !== null || dsh.signalCode !== null) throw new Error('NATIVE_DSH_START_FAILED');
      await delay(250, undefined, { signal: startup });
    }
    session = await createNativeRobotSession({ launchUrl: url, workspace: '/workspace', selection: profile.selection });
    client = await connectArenaDsh(url); startup.throwIfAborted();
    receipt.session_id = session.sessionId; receipt.selection = session.selection;
    receipt.profile_patch_sha256 = sha256(patch); receipt.loaded_prompt_sha256 = setup.prompt_sha256;
    receipt.candidate_manifest = trial.candidate_manifest;
    result = await dispatchNativeTrial({ trial: { ...trial, prompt_sha256: setup.prompt_sha256 }, instructions,
      sessionId: session.sessionId, client, admin, body, initialGoal: setup.initial_goal, signal: hard.signal,
      onBeforeCancel: async cancellation => {
        receipt.native_cancellation = cancellation;
        capture.beginCleanup(cancellation.reason);
        save(join(out, 'receipt.private.json'), receipt);
      },
      onSnapshot: async snapshot => save(join(out, 'native-follow.private.json'), snapshot),
      onIngress: async entry => { receipt.ingress ??= []; receipt.ingress.push(entry); save(join(out, 'receipt.private.json'), receipt); } });
    receipt.status = result.status; receipt.terminal_evidence = result.terminal_evidence; receipt.delivered_subgoals = result.delivered_subgoals;
  } catch (error) {
    receipt.status = hard.signal.aborted ? 'cancelled' : 'infra_failure';
    // Error prose can contain private data. Retain only a bounded symbolic class.
    receipt.error = /^[A-Z_0-9]+$/.test(error.message ?? '') ? error.message : error.name;
    if(error.navigationFailurePhase==='body_status_poll')receipt.failure_phase=error.navigationFailurePhase;
  } finally {
    // Mark our own shutdown before cancelling DSH closes its HTTP connection;
    // otherwise that deliberate abort is indistinguishable from a lost client.
    capture?.beginCleanup(hard.signal.aborted ? 'outer_stop' : 'trial_cleanup');
    if (client && session) await client.cancel(session.sessionId).catch(() => {});
    client?.close();
    // Stop native actor first; then finalize the private evaluator and services.
    if (children.length > 2) await stop(children[2]);
    if (admin) try {
      receipt.body_receipt = await admin.request('finish', { reason: receipt.status === 'timeout' ? 'timeout' : 'native_trial_end' });
      receipt.admitted = receipt.body_receipt.admitted; receipt.released = receipt.body_receipt.released;
    } catch { receipt.release_error = 'ADMIN_FINISH_UNAVAILABLE'; }
    for (const child of children.slice(0, 2)) await stop(child);
    if (capture) await capture.close();
    // Backend may have self-finalized at wall limit and removed the socket.
    const trace = join(instance, 'body-trace.private.jsonl');
    if (!receipt.body_receipt && existsSync(trace)) {
      const finals = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } }).filter(e => e.event === 'final');
      if (finals.length) { receipt.body_receipt = finals.at(-1); receipt.admitted = receipt.body_receipt.admitted; receipt.released = receipt.body_receipt.released; }
    }
    receipt.wire = capture?.wire ?? []; receipt.request_count = receipt.wire.length;
    receipt.local_rejections = capture?.rejections ?? [];
    const loads=setup && join(setup.jail,'workspace/candidate-module-loads.jsonl');
    receipt.module_loads=loads&&existsSync(loads)?readFileSync(loads,'utf8').trim().split('\n').filter(Boolean).map(l=>{try{return JSON.parse(l);}catch{return {event:'invalid_load_receipt'};}}):[];
    receipt.context_policy=trial.context_policy??null;
    if (receipt.body_receipt?.status === 'timeout' && !['infra_failure','integrity_failure','cancelled'].includes(receipt.status)) receipt.status = 'timeout';
    receipt.usage_unknown_requests = receipt.wire.filter(w => !w.usage).length;
    receipt.model_binding = verifyModelBinding(receipt, {hardAborted: hard.signal.aborted});
    receipt.model_binding_verified = receipt.model_binding.verified;
    receipt.prompt_wire_verified = receipt.wire.some(w => w.candidate_instructions_present);
    if (existsSync(out)) {
      try { await command(process.env.HABITAT_PYTHON, [lifecycle.setupScript ?? join(here, 'trial_setup.py'), '--verify', configPath], AbortSignal.timeout(10000)); receipt.inputs_unchanged = true; }
      catch { receipt.inputs_unchanged = false; receipt.status = 'integrity_failure'; }
      if (receipt.status === 'completed' && (!receipt.model_binding_verified || !receipt.prompt_wire_verified || !receipt.released)) receipt.status = 'integrity_failure';
      receipt.finalization_runtime={version:'terminal-cleanup-model-binding-v1',sha256:sha256(readFileSync(join(here,'timeout-finalization.mjs')))};
      recoverFinalizedTimeout(receipt,{hardAborted:hard.signal.aborted});
      receipt.finished_at = new Date().toISOString();
      save(join(out, 'receipt.private.json'), receipt);
      children.forEach((child, index) => writeFileSync(join(out, `process-${index}.private.log`), redactDshWebTokens(child.captured), { mode: 0o600 }));
    }
    clearTimeout(timer); clearTimeout(hardKill); process.removeListener('SIGTERM', onSignal); process.removeListener('SIGINT', onSignal);
  }
  // Never print task contents, metrics, answers or raw native/model errors.
  console.log(JSON.stringify({ trial_id: receipt.trial_id, scored: receipt.scored, status: receipt.status,
    requests: receipt.request_count, released: receipt.released }));
  if (['infra_failure', 'integrity_failure', 'cancelled'].includes(receipt.status)) process.exitCode = 1;
  return receipt;
}
