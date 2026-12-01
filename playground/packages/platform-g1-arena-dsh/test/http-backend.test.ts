import { createServer, type Server, type RequestListener } from "node:http";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableArenaClaims } from "../src/durable-claims.js";
import { HttpArenaBackend } from "../src/http-backend.js";
import { monotonicNowMs } from "../src/monotonic-clock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function temporary() {
  const directory = await mkdtemp(join(tmpdir(), "clawspine-arena-host-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function host(handler: RequestListener) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const description = { protocol: "clawspine.vla-episode.v1", robotId: "test-g1", embodiment: "test43",
  jointNames: Array.from({ length: 43 }, (_, index) => `test_joint_${index}`),
  policy: { provider: "test", model: "test", checkpointSha256: "a".repeat(64), controller: "test", embodiment: "test43", executionMode: "live" },
  goals: [{ taskId: "testtask", objectId: "testbox", sourceId: "testshelf", destinationId: "testbin" }], cameraKinds: ["rgb"] };

describe("authenticated loopback Arena transport", () => {
  it("rejects remote endpoints, embedded credentials and ambiguous base paths", () => {
    for (const url of ["http://example.com", "http://127.0.0.1/v1", "http://key@127.0.0.1", "https://127.0.0.1", "http://127.0.0.1?q=x"]) {
      expect(() => new HttpArenaBackend(url, "/test-token")).toThrow(/LOOPBACK/);
    }
  });
  it("requires owner-only token and supplies bearer authentication without exposing token in errors", async () => {
    const directory = await temporary(), tokenFile = join(directory, "token");
    const token = "x".repeat(64);
    await writeFile(tokenFile, token, { mode: 0o644 });
    const url = await host((request, response) => {
      expect(request.headers.authorization).toBe(`Bearer ${token}`);
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ ...description,
        clock: { kind: "linux-monotonic", clockId: "test-clock", nowMonotonicMs: monotonicNowMs() } }));
    });
    const backend = new HttpArenaBackend(url, tokenFile);
    await expect(backend.connect(new AbortController().signal)).rejects.toThrow(/INSECURE/);
    await chmod(tokenFile, 0o600);
    expect((await backend.connect(new AbortController().signal)).jointNames).toHaveLength(43);
    await backend.close();
  });
  it("does not silently project 29-joint legacy snapshots as the actual robot", async () => {
    const directory = await temporary(), tokenFile = join(directory, "token");
    await writeFile(tokenFile, "z".repeat(64), { mode: 0o600 });
    const url = await host((_request, response) => response.end(JSON.stringify({ ...description, jointNames: description.jointNames.slice(0, 29) })));
    await expect(new HttpArenaBackend(url, tokenFile).connect(new AbortController().signal)).rejects.toThrow(/DESCRIPTION_INVALID/);
  });
  it("calibrates local monotonic time and rejects a later producer epoch change", async () => {
    const directory = await temporary(), tokenFile = join(directory, "token");
    await writeFile(tokenFile, "t".repeat(64), { mode: 0o600 });
    let clockId = "epoch-one", offset = 10_000;
    const url = await host((_request, response) => response.end(JSON.stringify({ ...description,
      clock: { kind: "linux-monotonic", clockId, nowMonotonicMs: monotonicNowMs() + offset } })));
    const backend = new HttpArenaBackend(url, tokenFile), signal = new AbortController().signal;
    await expect(backend.connect(signal)).rejects.toThrow(/CLOCK_CALIBRATION/);
    offset = 0;
    await expect(backend.connect(signal)).resolves.toMatchObject({ clock: { clockId: "epoch-one" } });
    clockId = "epoch-two";
    await expect(backend.refreshDescription(signal)).rejects.toThrow(/EPOCH_CHANGED/);
    expect(backend.describe().clock.clockId).toBe("epoch-one");
    await backend.close();
  });
  it("binds snapshots and binary-frame clocks to the calibrated producer without rewriting UTC", async () => {
    const directory = await temporary(), tokenFile = join(directory, "token");
    await writeFile(tokenFile, "t".repeat(64), { mode: 0o600 });
    let clockId = "epoch-one", omitFrameClock = false;
    const url = await host((request, response) => {
      if (request.url === "/v1/describe") {
        response.end(JSON.stringify({ ...description,
          clock: { kind: "linux-monotonic", clockId: "epoch-one", nowMonotonicMs: monotonicNowMs() } }));
      } else if (request.url === "/v1/observe") {
        response.end(JSON.stringify({ robotId: description.robotId, capturedAtMs: Date.now() + 10_000, simTimeS: 0,
          joints: Object.fromEntries(description.jointNames.map(name => [name, { position: 0, velocity: 0 }])),
          clock: { kind: "linux-monotonic", clockId, capturedMonotonicMs: monotonicNowMs() } }));
      } else {
        response.setHeader("x-frame-encoding", "png"); response.setHeader("x-frame-sequence", "1");
        response.setHeader("x-frame-captured-at-ms", "1234"); response.setHeader("x-frame-width", "1");
        response.setHeader("x-frame-height", "1"); response.setHeader("x-frame-id", "fixture-camera");
        if (!omitFrameClock) {
          response.setHeader("x-frame-clock-kind", "linux-monotonic"); response.setHeader("x-frame-clock-id", clockId);
          response.setHeader("x-frame-captured-monotonic-ms", String(monotonicNowMs()));
        }
        response.end(Buffer.from("fixture-only-frame-bytes"));
      }
    });
    const backend = new HttpArenaBackend(url, tokenFile), signal = new AbortController().signal;
    await backend.connect(signal);
    const snapshot = await backend.observe(signal);
    expect(snapshot.capturedAtMs).toBeGreaterThan(Date.now());
    expect((await backend.readFrame("rgb", signal)).clock.clockId).toBe("epoch-one");
    expect((await backend.readFrame("rgb", signal)).capturedAtMs).toBe(1234);
    clockId = "foreign-epoch";
    await expect(backend.observe(signal)).rejects.toThrow(/CAPTURE_CLOCK_EPOCH_MISMATCH/);
    await expect(backend.readFrame("rgb", signal)).rejects.toThrow(/CAPTURE_CLOCK_EPOCH_MISMATCH/);
    clockId = "epoch-one"; omitFrameClock = true;
    await expect(backend.readFrame("rgb", signal)).rejects.toThrow(/FRAME_HEADER_MISSING/);
    await backend.close();
  });
});

describe("durable independent identity claims", () => {
  it("survives a fresh owner instance and consumes run, episode and physical IDs independently", async () => {
    const directory = await temporary();
    const identity = { robotId: "test", ownerId: "testowner", runId: "testrun", sourceSessionId: "testsession", episodeId: "testepisode", physicalInvocationId: "testcall" };
    expect(await new DurableArenaClaims(directory).claim(identity)).toBe(true);
    expect(await new DurableArenaClaims(directory).claim(identity)).toBe(false);
    expect(await new DurableArenaClaims(directory).claim({ ...identity, runId: "run2" })).toBe(false);
    expect(await new DurableArenaClaims(directory).claim({ ...identity, runId: "run3", episodeId: "episode3" })).toBe(false);
    expect(await new DurableArenaClaims(directory).claim({ ...identity, runId: "run4", episodeId: "episode4", physicalInvocationId: "call4" })).toBe(true);
  });
  it("admits at most one concurrent claim and requires an absolute durable root", async () => {
    expect(() => new DurableArenaClaims("relative")).toThrow(/ABSOLUTE/);
    const directory = await temporary();
    const identity = { robotId: "test", ownerId: "testowner", runId: "concurrent", sourceSessionId: "testsession", episodeId: "concurrentepisode", physicalInvocationId: "concurrentcall" };
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => new DurableArenaClaims(directory).claim(identity)));
    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });
});
