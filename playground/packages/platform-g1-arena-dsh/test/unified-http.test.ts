import { createServer, type RequestListener } from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { HttpUnifiedSimBackend } from "../src/unified-http.js";
import { DurableSimCommandClaims, createSimAdmission } from "../src/unified-execution.js";
import { monotonicNowMs } from "../src/monotonic-clock.js";
import { stableAgentSessionId, type TrustedToolInvocation } from "@clawspine/dsh-runtime";
import type { AttachmentStore } from "@clawspine/dsh-runtime/compat";
import { attachUnifiedSimFrame } from "../src/unified-image.js";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanups.splice(0).reverse()) await dispose(); });
async function fixture(handler: RequestListener) {
  const directory = await mkdtemp(join(tmpdir(), "clawspine-unified-http-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "token"); await writeFile(tokenFile, "test-only-".repeat(8), { mode: 0o600 });
  const server = createServer(handler); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const backend = new HttpUnifiedSimBackend(`http://127.0.0.1:${(server.address() as { port: number }).port}`, tokenFile);
  cleanups.push(() => backend.close()); return { directory, tokenFile, backend };
}
const describe = () => ({ protocol: "clawspine.unified-sim.v1", robotId: "test-g1", embodiment: "test43",
  clock: { kind: "linux-monotonic", clockId: "test-clock", nowMonotonicMs: monotonicNowMs() },
  jointNames: Array.from({ length: 43 }, (_, index) => `test_${index}`),
  policy: { provider: "test-only", model: "test-only", checkpointSha256: "a".repeat(64), controller: "test", embodiment: "test43", executionMode: "live" },
  skills: ["navigate", "manipulate"], cameraKinds: ["rgb", "depth", "third_person"], scene: { id: "test-scene" } });
it("requires explicit restart reconnection before accepting a different producer epoch", async () => {
  let clockId = "first-producer";
  const test = await fixture((_request, response) => response.end(JSON.stringify({ ...describe(),
    clock: { ...describe().clock, clockId } })));
  const signal = new AbortController().signal;
  await test.backend.connect(signal);
  clockId = "restarted-producer";
  await expect(test.backend.connect(signal)).rejects.toThrow("EPOCH_CHANGED");
  expect((await test.backend.connect(signal, { acceptRestartedClock: true })).clock.clockId).toBe(clockId);
});
it("uses one schema across scenes without any approved task catalog", async () => {
  let sceneId = "test-kitchen";
  const test = await fixture((request, response) => {
    expect(request.headers.authorization).toBe(`Bearer ${"test-only-".repeat(8)}`);
    response.end(JSON.stringify({ ...describe(), scene: { id: sceneId } }));
  });
  expect((await test.backend.connect(new AbortController().signal)).scene.id).toBe("test-kitchen");
  sceneId = "test-galileo"; expect((await test.backend.connect(new AbortController().signal)).scene.id).toBe("test-galileo");
});
it("accepts the real Python no-VLA provenance and capability schema without fabricating a checkpoint", async () => {
  // Read only the literal policy AST and execute the stdlib-only schema helper.
  // Synthetic articulation limits are test-only; this does not start Isaac or prove physical motion.
  const directory = fileURLToPath(new URL("../../../tools/vla_isaac/", import.meta.url));
  const pythonDescription = JSON.parse(execFileSync("/usr/bin/python3", ["-c", [
    "import ast,json,runpy,sys",
    "from pathlib import Path",
    "root=Path(sys.argv[1])",
    "tree=ast.parse((root/'docker/serve_unified_scene.py').read_text())",
    "policy=next(ast.literal_eval(node.value) for node in tree.body if isinstance(node,ast.Assign) and any(isinstance(target,ast.Name) and target.id=='WHOLE_BODY_POLICY' for target in node.targets))",
    "module=runpy.run_path(str(root/'vla_isaac/whole_body.py'))",
    "upper=['test_arm_'+str(i) for i in range(3)]",
    "names=upper+['test_lower_'+str(i) for i in range(40)]",
    "capability=module['describe_whole_body'](names,[[-3.,3.] for _ in names],upper)",
    "print(json.dumps(dict(policy=policy,jointNames=names,wholeBody=capability,embodiment=policy['embodiment'])))",
  ].join("\n"), directory], { encoding: "utf8" })) as Record<string, unknown>;
  let skills = ["navigate", "whole_body"];
  let overrides: Record<string, unknown> = {};
  const test = await fixture((_request, response) => response.end(JSON.stringify({ ...describe(), ...pythonDescription, skills, ...overrides })));
  const connected = await test.backend.connect(new AbortController().signal);
  expect(connected.skills).toEqual(["navigate", "whole_body"]);
  expect(connected.policy).toMatchObject({ controller: "homie_v2", executionMode: "live", vlaRequired: false });
  expect(connected.policy).not.toHaveProperty("checkpointSha256");
  expect(connected.wholeBody?.jointNames).toHaveLength(3);
  overrides = { policy: { ...pythonDescription.policy as object, provider: "other-plugin", model: "other-controller", checkpointSha256: "controller-asset-metadata" },
    wholeBody: { ...pythonDescription.wholeBody as object, schema: "plugin.whole-body.v2", maxJointSpeedRadps: null, durationMaxMs: null } };
  expect((await test.backend.connect(new AbortController().signal)).wholeBody?.schema).toBe("plugin.whole-body.v2");
  for (const patch of [
    { wholeBody: undefined }, { wholeBody: { ...pythonDescription.wholeBody as object, schema: "" } },
    { policy: { ...pythonDescription.policy as object, vlaRequired: true } },
    { policy: { ...pythonDescription.policy as object, executionMode: "test" } },
  ]) {
    overrides = patch; await expect(test.backend.connect(new AbortController().signal)).rejects.toThrow(/DESCRIPTION_INVALID/);
  }
  overrides = {}; skills = ["navigate", "manipulate", "whole_body"];
  await expect(test.backend.connect(new AbortController().signal)).rejects.toThrow(/DESCRIPTION_INVALID/);
});
it("still rejects missing and invalid checkpoint provenance in the unchanged VLA mode", async () => {
  let checkpoint: unknown = undefined;
  const test = await fixture((_request, response) => response.end(JSON.stringify({ ...describe(), policy: { ...describe().policy, checkpointSha256: checkpoint } })));
  for (const invalid of [undefined, null, "", "not-a-sha", "A".repeat(64)]) {
    checkpoint = invalid; await expect(test.backend.connect(new AbortController().signal)).rejects.toThrow(/DESCRIPTION_INVALID/);
  }
  checkpoint = "a".repeat(64); expect((await test.backend.connect(new AbortController().signal)).skills).toContain("manipulate");
});
it("rejects old goal-catalog descriptions and insecure token files", async () => {
  const test = await fixture((_request, response) => response.end(JSON.stringify({ ...describe(), goals: [{ taskId: "test-oracle" }] })));
  await expect(test.backend.connect(new AbortController().signal)).rejects.toThrow(/DESCRIPTION_INVALID/);
  await chmod(test.tokenFile, 0o644);
  await expect(test.backend.connect(new AbortController().signal)).rejects.toThrow(/TOKEN_FILE_INSECURE/);
  const link = join(test.directory, "token-link"); await symlink(test.tokenFile, link);
  await expect(new HttpUnifiedSimBackend(test.backend.baseURL, link).connect(new AbortController().signal)).rejects.toThrow(/TOKEN_FILE_INSECURE/);
});
it("binds actual snapshot/joint/frame telemetry to one monotonic producer", async () => {
  let foreign = false;
  const test = await fixture((request, response) => {
    if (request.url === "/v1/describe") return response.end(JSON.stringify(describe()));
    if (request.url === "/v1/observe") return response.end(JSON.stringify({ robotId: "test-g1", sequence: 1, capturedAtMs: 1234, simTimeS: 0.5,
      clock: { kind: "linux-monotonic", clockId: foreign ? "other" : "test-clock", capturedMonotonicMs: monotonicNowMs() },
      joints: Object.fromEntries(describe().jointNames.map(name => [name, { position: 0, velocity: 0 }])), streams: [{ name: "test", healthy: true, ageMs: 0, maxAgeMs: 1000 }] }));
    for (const [name, value] of Object.entries({ "x-frame-clock-kind": "linux-monotonic", "x-frame-clock-id": foreign ? "other" : "test-clock",
      "x-frame-captured-monotonic-ms": String(monotonicNowMs()), "x-frame-encoding": "32FC1", "x-frame-sequence": "1",
      "x-frame-captured-at-ms": "1234", "x-frame-width": "1", "x-frame-height": "1", "x-frame-id": "test-depth" })) response.setHeader(name, value);
    response.end(Buffer.from(new Float32Array([1.5]).buffer));
  });
  const signal = new AbortController().signal; await test.backend.connect(signal);
  expect((await test.backend.observe(signal)).capturedAtMs).toBe(1234);
  const frame = await test.backend.readFrame("depth", signal); expect(frame.encoding).toBe("32FC1"); expect(frame.bytes.length).toBe(4);
  let png: Uint8Array | undefined;
  const image = await attachUnifiedSimFrame(frame, { async saveImage(value: { data: Uint8Array }) {
    png = value.data; return { id: "test-http-depth", mediaType: "image/png" };
  } } as unknown as AttachmentStore, signal);
  expect(image.canonical).toMatchObject({ encoding: "32FC1", is_bigendian: 0, step: 4 });
  expect(Array.from(png?.subarray(0, 8) ?? [])).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  foreign = true; await expect(test.backend.observe(signal)).rejects.toThrow(/EPOCH_MISMATCH/);
  await expect(test.backend.readFrame("depth", signal)).rejects.toThrow(/EPOCH_MISMATCH/);
});
it("durable command dedup permits different calls in the same parent run and rejects restart replay", async () => {
  const test = await fixture((_request, response) => response.end("{}"));
  const parent: TrustedToolInvocation = { robotId: "test-g1", pluginId: "hr-manipulation", sessionId: stableAgentSessionId("test-g1", "hr-manipulation"),
    invocation: { robotId: "test-g1", runId: "test-run", commandId: "parent", toolName: "manipulation_goal", args: { intent: "test" },
      principal: { id: "test", kind: "agent", roles: [] }, sourceAgentId: "mission-agent", sourceSessionId: "test", priorityTier: "high-reflex", deadlineMs: Date.now() + 60_000 } };
  const first = createSimAdmission(parent, "manipulate", { intent: "test-close" }, "test-owner", "test-a");
  const second = createSimAdmission(parent, "manipulate", { intent: "test-open" }, "test-owner", "test-b");
  const directory = join(test.directory, "claims");
  await new DurableSimCommandClaims(directory).claim(first);
  await new DurableSimCommandClaims(directory).claim(second);
  await expect(new DurableSimCommandClaims(directory).claim(first)).rejects.toThrow(/CONSUMED/);
  expect(() => new DurableSimCommandClaims("relative")).toThrow(/ABSOLUTE/);
});
it("selects real right/full camera and preserves measured binocular metadata through attachment", async () => {
  let path = "";
  const test = await fixture((request, response) => {
    if (request.url === "/v1/describe") return response.end(JSON.stringify(describe()));
    path = request.url!;
    for (const [name, value] of Object.entries({ "x-frame-clock-kind": "linux-monotonic", "x-frame-clock-id": "test-clock",
      "x-frame-captured-monotonic-ms": String(monotonicNowMs()), "x-frame-encoding": "png", "x-frame-sequence": "7",
      "x-frame-captured-at-ms": "1234", "x-frame-width": "1920", "x-frame-height": "1080", "x-frame-id": "capture-7",
      "x-frame-eye": "right", "x-frame-sensor-id": "robot_right_cam", "x-frame-resolution": "full", "x-frame-stereo-baseline-m": "0.065",
      "x-frame-fov": JSON.stringify({ horizontalFovDeg: 120, verticalFovDeg: 90 }),
      "x-frame-intrinsics": JSON.stringify({ fx: 554.2562584220409, fy: 540, cx: 960, cy: 540, width: 1920, height: 1080 }) })) response.setHeader(name, value);
    response.end(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });
  const signal = new AbortController().signal; await test.backend.connect(signal);
  const frame = await test.backend.readFrame("rgb", signal, { eye: "right", resolution: "full" });
  expect(path).toBe("/v1/frame?kind=rgb&eye=right&resolution=full");
  expect(frame).toMatchObject({ eye: "right", sensorId: "robot_right_cam", resolution: "full", stereoBaselineM: .065, width: 1920, height: 1080 });
  const attached = await attachUnifiedSimFrame(frame, { async saveImage() { return { id: "fixture-stereo", mediaType: "image/png" }; } } as unknown as AttachmentStore, signal);
  expect(attached.canonical).toMatchObject({ eye: "right", intrinsics: { fy: 540 }, fov: { horizontalFovDeg: 120 } });
  await expect(test.backend.readFrame("rgb", signal, { eye: "center" as "left" })).rejects.toThrow("SIM_CAMERA_SELECTOR_INVALID");
});
