import assert from "node:assert/strict";
import { AgentSupervisor, stableAgentSessionId } from "./local/index.js";
import * as local from "./local/compat/index.js";
import * as backend from "./backend/compat/index.js";
import {
  AgentLoop, AgentRegistry, Context, installJsonlSessionPersistence, LlmRuntime,
  SessionProjectionRegistry, SessionStore, SystemPrompt, NativeToolExecutor, ToolRuntime,
} from "./backend/compat/agent-loop.js";

const [persistenceRoot, phase] = process.argv.slice(2);
const ctx = new Context();
new SessionStore(ctx);
new SessionProjectionRegistry(ctx);
await ctx.plugin(AgentRegistry).await();
new LlmRuntime(ctx);
new SystemPrompt(ctx, {});
new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx));
await installJsonlSessionPersistence(ctx, { root: persistenceRoot, compression: "none" });
await ctx.plugin(AgentLoop, { agents: [] }).await();
const spec = {
  id: "native-restart", preset: "clawspine-native-restart", subscriptions: [],
  toolAllowlist: [], requiredModalities: ["text"], interactionMode: "event-driven",
  priorityTier: "background", publishes: [], modelRole: "reasoning", webInteraction: "disabled",
};
const sessionId = stableAgentSessionId("robot-symlinks", spec.id);
assert.notEqual(local.SessionPersistenceNotFoundError, backend.SessionPersistenceNotFoundError);
if (phase === "create") {
  await assert.rejects(ctx.sessionPersistence.open(sessionId, "read"), (error) => {
    assert.equal(error instanceof backend.SessionPersistenceNotFoundError, true);
    assert.equal(error instanceof local.SessionPersistenceNotFoundError, false);
    return true;
  });
}
const plugins = {
  require() { return spec; },
  async prepare(requested, setup) {
    return {
      spec: requested,
      model: {
        binding: { role: "reasoning", provider: "offline", model: "offline", requiredModalities: ["text"] },
        modelInfo: { provider: "offline", id: "offline", inputModalities: ["text"] },
      },
      agentOptions: { provider: "offline", model: "offline" },
      setup,
      terminal: undefined,
    };
  },
};
const supervisor = new AgentSupervisor(ctx, plugins);
try {
  await supervisor.open({ robotId: "robot-symlinks", pluginId: spec.id, mode: "restore-or-create" });
  const session = ctx.agents.get(sessionId).session;
  const events = session.snapshotEvents();
  assert.equal(session.header.cwd, undefined);
  assert.equal(events.filter(({ type }) => type === "model/selection").length, 1);
  assert.equal(events.filter(({ type }) => type === "turn/start").length, 0);
  const seedMarkers = events.filter(({ type }) => type === "session/end-seed").length;
  assert.equal(seedMarkers, phase === "create" ? 0 : 1);
  assert.equal((await ctx.sessionPersistence.stat(sessionId)).header.id, sessionId);
  console.log(JSON.stringify({ phase, sessionId, seedMarkers, distinctNativeErrorClasses: true }));
} finally {
  await supervisor.dispose();
  await ctx.fiber.dispose();
}
