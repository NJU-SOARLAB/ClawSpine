/**
 * End-to-end integration test: Real DSH AgentLoop + NativeRobotRuntime(operate) +
 * universal mountBodyPlugin + real Unix Domain Socket + real Python daemon.py (--mock).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { homedir } from 'node:os';

import NativeRobotRuntime from '../../../packages/dsh-runtime/dist/native.js';
import { mountBodyPlugin } from '../../../packages/dsh-runtime/dist/body-plugin.js';
import { createUserMessage, SessionId, ToolCallId } from '../../../packages/dsh-runtime/dist/compat/index.js';
import {
  AgentLoop,
  AgentRegistry,
  Context,
  LlmRuntime,
  NativeToolExecutor,
  SessionProjectionRegistry,
  SessionStore,
  SystemPrompt,
  ToolRuntime,
} from '../../../packages/dsh-runtime/dist/compat/agent-loop.js';
import { createPiperBodyClient } from './body-client.mjs';

const python = process.env.PIPER_PYTHON || join(homedir(), '.local/share/clawspine/piper/venv/bin/python');

test('PiPER v2 end-to-end: UDS daemon.py + universal BodyPlugin + DSH EventBridge', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'clawspine-piper-v2-e2e-'));
  const ctx = new Context();
  new SessionStore(ctx);
  new SessionProjectionRegistry(ctx);
  await ctx.plugin(AgentRegistry).await();
  new LlmRuntime(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await ctx.plugin(AgentLoop, { agents: [] }).await();

  const nativeFiber = ctx.plugin(NativeRobotRuntime, {
    robotId: 'piper-e2e-mock',
    workspace,
    environment: 'real',
    profile: 'operate',
    bodyProtocol: true,
  });
  await nativeFiber.await();
  const robot = ctx.clawspineRobot;
  await robot.ready;

  const client = await createPiperBodyClient({
    python,
    robotId: 'piper-e2e-mock',
    arms: { arm1: 'mock-a', arm2: 'mock-b' },
    spacingM: 0.63,
    workspace,
    mock: true,
  });
  const mounted = await mountBodyPlugin({ ctx, robot, client });
  const handle = await ctx.agents.create({ sessionId: SessionId('piper-v2-e2e'), meta: { cwd: workspace } });
  handle.agent.model.select({ provider: 'mock', model: 'mock-model' });
  mounted.bridge.attachAgent(handle.agent, true);

  let seq = 0;
  const invoke = (name, args = {}) => ctx.tools.execute({
    calls: [{ type: 'tool-call', id: ToolCallId(`e2e-${++seq}`), name, arguments: JSON.stringify(args) }],
    agent: handle.agent,
    signal: new AbortController().signal,
  }).then(batch => batch.results[0].result);

  try {
    // 1. Fact card is lean (operate mode, no benchmark rules).
    const prompt = robot.instructions();
    assert.ok(prompt.includes('piper-e2e-mock'));
    assert.ok(prompt.split(/\s+/).length < 220, `Prompt too long: ${prompt.split(/\s+/).length} words`);

    // 2. look returns live state digest with FK eeXyzM for both arms.
    const looked = await invoke('look', {});
    assert.equal(looked.isError, false, JSON.stringify(looked));
    assert.equal(looked.value.state.mode, 'READY');
    assert.equal(looked.value.state.digest.arms.arm1.eeXyzM.length, 3);

    // 3. check validates a reachable relative Cartesian move and rejects a colliding dual-arm plan.
    const goodCheck = await invoke('check', {
      skill: 'move_to',
      params: { arm: 'arm1', relative: [0.02, 0.0, 0.03] },
    });
    assert.equal(goodCheck.isError, false);
    assert.equal(goodCheck.value.reachable, true, JSON.stringify(goodCheck.value));

    const badCheck = await invoke('check', {
      skill: 'bimanual_trajectory',
      params: { steps: [[[-88, 85, -20, 0, 0, 0], [88, 85, -20, 0, 0, 0]]] },
    });
    assert.equal(badCheck.isError, false);
    assert.equal(badCheck.value.reachable, false);

    // 4. move_to executes real IK over persistent UDS daemon and succeeds synchronously.
    const moved = await invoke('move_to', { arm: 'arm1', relative: [0.02, 0.0, 0.03], speed: 40 });
    assert.equal(moved.isError, false, JSON.stringify(moved));
    assert.equal(moved.value.status, 'succeeded');

    // 5. stop enters HOLD without latching -> next move_joints auto-clears HOLD!
    const stopped = await invoke('stop', { reason: 'pause check' });
    assert.equal(stopped.value.state.mode, 'HOLD');
    const movedAfterHold = await invoke('move_joints', { arm: 'arm2', positions: [5, 20, -25, 0, 15, 0], speed: 40 });
    assert.equal(movedAfterHold.isError, false, JSON.stringify(movedAfterHold));
    assert.equal(movedAfterHold.value.status, 'succeeded');

    // 6. Fast-stop human utterance pauses -> unprompted resume() rejected -> human continue -> resume() succeeds!
    handle.agent.inbox.append('next-step', createUserMessage({ content: [{ type: 'text', text: '停' }], source: { kind: 'user' } }));
    for (let i = 0; i < 30 && !robot.isHumanLatched(); i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(robot.isHumanLatched(), true);

    const deniedResume = await invoke('resume', {});
    assert.equal(deniedResume.isError, true);

    handle.agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } }));
    const okResume = await invoke('resume', {});
    assert.equal(okResume.isError, false, JSON.stringify(okResume));
    assert.equal(okResume.value.state.mode, 'READY');
  } finally {
    await mounted.dispose();
    await handle.dispose();
    await ctx.fiber.dispose();
    await rm(workspace, { recursive: true, force: true });
  }
});
