import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import NativeRobotRuntime from "@clawspine/dsh-runtime/native";
import type { ClawSpineMediaHost } from "@clawspine/dsh-runtime";
import { Context, SessionId, ToolCallId, type AttachmentStore } from "@clawspine/dsh-runtime/compat";
import { AgentLoop, AgentRegistry, LlmRuntime, SessionProjectionRegistry, SessionStore, SystemPrompt, ToolRuntime } from "@clawspine/dsh-runtime/compat/agent-loop";
import NativeG1SimPlatform from "../src/native.js";
import { monotonicNowMs } from "../src/monotonic-clock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Real DSH runtime/registry + platform/Core + loopback HTTP; synthetic body only.
 * No model response, physical command, scene success, or GPU is simulated as real. */
async function setup(options: { depth?: boolean } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "clawspine-native-recovery-fixture-"));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));
  const token = "native-recovery-fixture-token-".repeat(3), tokenFile = join(workspace, "token");
  await writeFile(tokenFile, token, { mode: 0o600 });
  let epoch = "fixture-first-body", restartCount = 0, sequence = 1, failRestart = false, streamAgeMs = 0;
  const calls: string[] = [], publications: { kind: string; url: string; data: Uint8Array; mediaType: string }[] = [], revoked: string[] = [];
  let savedImages = 0;
  const jointNames = ["fixture_arm"];
  const server = createServer((request, response) => {
    calls.push(request.url ?? "");
    if (request.headers.authorization !== "Bearer " + token) { response.statusCode = 401; response.end(); return; }
    const clock = { kind: "linux-monotonic", clockId: epoch, capturedMonotonicMs: monotonicNowMs() };
    if (request.url === "/v1/describe") return response.end(JSON.stringify({ protocol: "clawspine.unified-sim.v1", robotId: "fixture-g1", embodiment: "fixture-only",
      clock: { kind: clock.kind, clockId: epoch, nowMonotonicMs: monotonicNowMs() }, jointNames,
      policy: { provider: "fixture", model: "fixture", controller: "fixture", embodiment: "fixture-only", executionMode: "live", vlaRequired: false },
      skills: ["navigate", "whole_body"], cameraKinds: ["rgb", "third_person", ...(options.depth ? ["depth"] : [])], scene: { id: "fixture-scene" },
      wholeBody: { schema: "fixture.whole-body.v1", jointNames }, controlMode: "whole_body" }));
    if (request.url === "/v1/observe") return response.end(JSON.stringify({ robotId: "fixture-g1", clock, sequence, capturedAtMs: Date.now(), simTimeS: 0,
      joints: { fixture_arm: { position: 0, velocity: 0 } }, pose: { frame: "world", position: { x: 0, y: 0, z: 0.75 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      objects: { secret_box: { position: { x: 12, y: 13, z: 14 }, joints: [] } }, kinematics: { privateWorldJacobian: [1, 2, 3] },
      execution: null, streams: [{ name: "fixture", ageMs: streamAgeMs, maxAgeMs: 2000, healthy: streamAgeMs < 2000 }] }));
    if (request.url?.startsWith("/v1/frame?")) {
      const depth = request.url.includes("kind=depth");
      for (const [name, value] of Object.entries({ "x-frame-clock-kind": clock.kind, "x-frame-clock-id": epoch,
        "x-frame-captured-monotonic-ms": String(clock.capturedMonotonicMs), "x-frame-encoding": depth ? "32FC1" : "png", "x-frame-sequence": String(sequence),
        "x-frame-captured-at-ms": String(Date.now()), "x-frame-width": "1", "x-frame-height": "1", "x-frame-id": epoch })) response.setHeader(name, value);
      if (depth) { const value = Buffer.alloc(4); value.writeFloatLE(2); return response.end(value); }
      return response.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    if (request.url === "/v1/pointcloud") return response.end(JSON.stringify({ points: [[1, 2, 3]], cameraPoints: [[0, 0, 2]], colors: [[255, 0, 0]],
      frameId: "world", sequence, capturedAtMs: Date.now(), stride: 2,
      intrinsics: { width: 1, height: 1, fx: 2, fy: 3, cx: .5, cy: .5 },
      cameraPose: { frame: "world", convention: "ros-optical", position: { x: 1, y: 2, z: 1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } }));
    if (request.url === "/v1/restart" && request.method === "POST") {
      request.resume(); restartCount += 1; epoch = "fixture-restarted-body-" + restartCount; sequence = 1;
      if (failRestart) { failRestart = false; response.statusCode = 500;
        return response.end(JSON.stringify({ error: "fixture new body failed", receipt: {
          previousBodyTerminated: true, ready: false, sceneReset: true, generation: restartCount,
        } })); }
      return response.end(JSON.stringify({ environment: "simulation", ready: true, sceneReset: true, generation: restartCount, bodyRunId: epoch,
        sessionPreserved: true, evidencePreserved: true, previousBodyTerminated: true }));
    }
    response.statusCode = 404; response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // Both workspaces link the same installed Cordis implementation. TypeScript's
  // cross-workspace declaration augmentation gives its private symbols two
  // identities; normalize only this test's composition boundary, not services.
  const ctx = new Context() as unknown as ConstructorParameters<typeof NativeRobotRuntime>[0];
  cleanups.push(() => ctx.fiber.dispose());
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); new AgentRegistry(ctx); new LlmRuntime(ctx);
  new SystemPrompt(ctx, {}); new ToolRuntime(ctx, { mode: "both" }); new AgentLoop(ctx, AgentLoop.Config({ agents: [], maxParallelToolCalls: 1 }));
  ctx.provide("attachments", { saveImage() { savedImages++; throw new Error("Live previews must not persist tool attachments"); } } as unknown as AttachmentStore);
  let nativeRpc!: (endpoint: string, payload?: unknown) => Promise<{ ok: boolean; value?: unknown }>;
  ctx.provide("connection", { rpc: { handle(prefix: string, handler: typeof nativeRpc) {
    if (prefix === "/clawspine-native") nativeRpc = handler; return () => undefined;
  } } } as never);
  ctx.provide("clawspineMedia", { registerProvider: () => ({
    publish: (value: { kind: string; data: Uint8Array; mediaType: string }) => { const result = { ...value, url: "/fixture-media/" + publications.length }; publications.push(result); return result; },
    revoke: (url: string) => { revoked.push(url); }, dispose() {},
  }) } as unknown as ClawSpineMediaHost);
  const runtime = new NativeRobotRuntime(ctx, { robotId: "fixture-g1", workspace, defaultSessionId: "fixture-native-session", environment: "simulation",
    simulationLifecycle: { baseURL, tokenFile } });
  await runtime.ready;
  const platform = new NativeG1SimPlatform(ctx, { robotId: "fixture-g1", baseURL, tokenFile, claimsDir: join(workspace, "claims") });
  await platform.ready;
  const handle = await ctx.agents.create({ sessionId: SessionId("fixture-native-session"), meta: { cwd: workspace } });
  let call = 0;
  const invoke = (name: string, args: unknown = {}) => ctx.tools.execute({ callId: ToolCallId("fixture-" + ++call), name, arguments: args,
    agent: handle.agent, signal: new AbortController().signal });
  return { ctx, runtime, platform, invoke, calls, publications, revoked, failNextRestart() { failRestart = true; },
    setStreamAgeMs(value: number) { streamAgeMs = value; },
    settings: (patch: unknown) => nativeRpc("settings/update", patch), get savedImages() { return savedImages; },
    get epoch() { return epoch; }, get restartCount() { return restartCount; } };
}

it("the real native poll records its first rejected stream and still requests the unchanged stop", async () => {
  const test = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const stop = vi.spyOn(test.platform.skills, "requestStop").mockResolvedValue(undefined);
  vi.spyOn(test.platform.skills, "busy", "get").mockReturnValue(true);
  const identity = { robotId: "fixture-g1", ownerId: "owner", runId: "run", sourceSessionId: "session", episodeId: "episode", physicalInvocationId: "command" };
  vi.spyOn(test.platform.skills, "activeIdentity", "get").mockReturnValue(identity);
  test.setStreamAgeMs(2000);
  await expect.poll(() => stop.mock.calls.length).toBeGreaterThan(1);
  expect(stop.mock.calls.every(([reason]) => reason === "Actual simulator observations unavailable/stale or human stop")).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
  const event = JSON.parse(warn.mock.calls[0]![0] as string) as { snapshot: { ageMs: number }; readMonotonicMs: number };
  expect(event).toMatchObject({ schema: "native-first-stale-event/v1", identity,
    stopReasonCategories: ["required-stream-rejected"], requiredStreams: [{ name: "fixture", ageMs: 2000, maxAgeMs: 2000, healthy: false }] });
  expect(event.snapshot.ageMs).toBeLessThan(2000);
  expect(event.readMonotonicMs).toBeGreaterThan(0);
});

it("denies the scene oracle by default, filters normal/code-native reads, and leaves body health intact when sensors are disabled", async () => {
  const test = await setup();
  expect((await test.invoke("read_scene")).isError).toBe(true);
  expect(JSON.stringify(await test.invoke("read_health_metrics"))).not.toContain("secret_box");
  expect(JSON.stringify(await test.invoke("read_whole_body_state"))).toContain("fixture_arm");
  await test.settings({ observations: { joints: false, odometry: false, rgb: false, thirdPerson: false, depth: false, contacts: false } });
  const health = JSON.stringify(await test.invoke("read_health_metrics")), body = JSON.stringify(await test.invoke("read_whole_body_state"));
  expect(health).not.toContain("secret_box"); expect(health).not.toContain("privateWorldJacobian");
  expect(body).not.toContain('"joints":'); expect(body).not.toContain('"pose":'); expect(body).not.toContain("privateWorldJacobian");
  expect((await test.invoke("read_pose")).isError).toBe(true); expect((await test.invoke("read_camera")).isError).toBe(true);
  expect(test.platform.telemetry.getSnapshot("fixture-g1")?.synchronized).toBe(true);
  expect((test.platform as unknown as { backend?: unknown }).backend).toBeUndefined();
  expect((test.platform.skills as unknown as { backend?: unknown }).backend).toBeUndefined();
  await test.settings({ privilegedInfo: true });
  expect(JSON.stringify(await test.invoke("read_scene"))).toContain("secret_box");
  expect((await test.invoke("read_pose")).isError).toBe(false);
});

it("publishes genuine depth PNG and calibrated binary cloud only in memory, revoking them when disabled", async () => {
  const test = await setup({ depth: true });
  await expect.poll(() => test.publications.map(value => value.kind)).toEqual(expect.arrayContaining(["rgb", "third-person", "depth", "point-cloud"]));
  const depth = test.publications.find(value => value.kind === "depth")!;
  expect(Array.from(depth.data.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const cloud = test.publications.find(value => value.kind === "point-cloud")!;
  expect(cloud.data.byteLength).toBe(15); expect(new DataView(cloud.data.buffer, cloud.data.byteOffset).getFloat32(0, true)).toBe(1);
  expect(test.platform.telemetry.getSnapshot("fixture-g1")?.state.pointCloud).toMatchObject({
    intrinsics: { fx: 2, fy: 3 }, cameraPose: { convention: "ros-optical", position: { x: 1, y: 2, z: 1 } },
  });
  expect(test.savedImages).toBe(0);
  await test.settings({ observations: { odometry: false, rgb: false } });
  await expect.poll(() => test.platform.telemetry.getSnapshot("fixture-g1")?.state.pointCloud).toMatchObject({ frame: "camera-optical", hasColor: false });
  expect(test.platform.telemetry.getSnapshot("fixture-g1")?.state.pointCloud).not.toHaveProperty("cameraPose");
  const cameraCloud = test.publications.filter(value => value.kind === "point-cloud").at(-1)!;
  expect(cameraCloud.data.byteLength).toBe(12); expect(new DataView(cameraCloud.data.buffer, cameraCloud.data.byteOffset).getFloat32(8, true)).toBe(2);
  await test.settings({ observations: { depth: false } });
  const snapshot = test.platform.telemetry.getSnapshot("fixture-g1")!;
  expect(snapshot.state.pointCloud).toBeUndefined(); expect((snapshot.state.media as Record<string, unknown>).depth).toBeUndefined();
  expect(test.revoked).toContain(depth.url); expect(test.revoked).toContain(cameraCloud.url); expect(test.savedImages).toBe(0);
});

it("executes an explicitly human-requested simulation restart after an earlier human Stop", async () => {
  const test = await setup();
  await test.runtime.stop("Human stopped an earlier attempt");
  expect((await test.invoke("restart_simulation", { reason: "autonomous reset" })).isError).toBe(true);
  expect(await test.invoke("restart_simulation", { reason: "User now asks to restart", humanRequested: true }))
    .toMatchObject({ isError: false, value: { ready: true, sceneReset: true, automaticMotionReplay: false, stopped: false } });
  expect(test.restartCount).toBe(1);
  await test.settings({ allowSimulationRestart: false });
  expect((await test.invoke("restart_simulation", { reason: "User asks but settings deny", humanRequested: true })).isError).toBe(true);
  expect(test.restartCount).toBe(1);
});

it("preserves failed reset as failure and allows explicit retry after old-body termination proof", async () => {
  const test = await setup(); test.failNextRestart();
  const failed = await test.invoke("restart_simulation", { reason: "fixture failed new body" });
  expect(failed.isError).toBe(true);
  expect(test.runtime.status().recovering).toBe(false);
  expect(test.platform.skills.busy).toBe(false);
  expect(test.platform.execution.activeCount).toBe(0);
  const retried = await test.invoke("restart_simulation", { reason: "fixture explicit retry" });
  expect(retried).toMatchObject({ isError: false, value: { generation: 2, ready: true, automaticMotionReplay: false } });
  expect(JSON.stringify(await test.invoke("read_whole_body_state"))).toContain("fixture-restarted-body-2");
  expect(test.calls.some(path => path === "/v1/execute")).toBe(false);
});

it("agent-origin recovery reaches ACTIVE through actual platform boot health without scene reset", async () => {
  const test = await setup();
  expect((await test.invoke("emergency_stop", { reason: "fixture invalid command" })).isError).toBe(false);
  expect(test.platform.safety.snapshot.state).toBe("ESTOP_LATCHED");
  const recovered = await test.invoke("recover_robot", { reason: "fixture controller repaired; observe health" });
  expect(recovered).toMatchObject({ isError: false, value: { stopped: false, safetyState: "BOOTING", sceneReset: false, healthValidationPending: true, automaticMotionReplay: false } });
  await expect.poll(() => test.platform.safety.snapshot.state, { timeout: 7000, interval: 100 }).toBe("ACTIVE");
  expect(test.platform.telemetry.getSnapshot("fixture-g1")?.synchronized).toBe(true);
  expect(test.restartCount).toBe(0);
  expect(test.calls.some(path => path === "/v1/execute")).toBe(false);
}, 10000);

it("agent tools cannot release human Stop; explicit human resume uses the same real recovery", async () => {
  const test = await setup();
  await test.runtime.stop("fixture actual human Stop");
  expect(test.platform.safety.snapshot.state).toBe("ESTOP_LATCHED");
  expect((await test.invoke("recover_robot", { reason: "agent retry" })).isError).toBe(true);
  expect((await test.invoke("restart_simulation", { reason: "agent reset" })).isError).toBe(true);
  expect(test.restartCount).toBe(0);
  expect(test.runtime.stopSource).toBe("human");
  expect(await test.runtime.recover("fixture human Resume", "human")).toMatchObject({ stopped: false, safetyState: "BOOTING", sceneReset: false });
  expect(test.runtime.stopSource).toBeUndefined();
});

it("explicit restart rebinds producer epoch, republishes reset-sequence cameras and retains native session", async () => {
  const test = await setup();
  await expect.poll(() => test.publications.length).toBe(2);
  const oldUrls = test.publications.map(value => value.url), before = test.runtime.getSessionBinding();
  const restarted = await test.invoke("restart_simulation", { reason: "fixture recovery exhausted, begin a new simulation attempt" });
  expect(restarted).toMatchObject({ isError: false, value: { environment: "simulation", ready: true, generation: 1, sceneReset: true,
    lowReflexRegistrationsReset: true, evidencePreserved: true, automaticMotionReplay: false, safetyState: "BOOTING" } });
  expect(JSON.stringify(await test.invoke("read_whole_body_state"))).toContain("fixture-restarted-body-1");
  expect(test.runtime.getSessionBinding()).toEqual(before);
  expect(test.ctx.agents.get(SessionId("fixture-native-session"))).toBeDefined();
  expect(test.revoked).toEqual(expect.arrayContaining(oldUrls));
  await expect.poll(() => test.publications.length, { timeout: 2000 }).toBe(4);
  await expect.poll(() => test.platform.safety.snapshot.state, { timeout: 7000, interval: 100 }).toBe("ACTIVE");
  expect(test.calls.some(path => path === "/v1/execute")).toBe(false);
}, 10000);
