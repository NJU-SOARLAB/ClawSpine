import assert from "node:assert/strict";
import { test } from "node:test";
import { createEncoderFrameObserver, createSerializedReportWriter, ffmpegArguments, parseArguments, RECORDING_READY_MARKER } from "./record_dsh_window.mjs";

const valid = ["--window-id", "0x1234", "--display", ":1", "--task-id", "task-01", "--output", "/tmp/new-dsh-task-01"];

test("requires an explicit local nonzero window; never defaults to recording the desktop", () => {
  assert.equal(parseArguments(valid).windowId, 0x1234);
  for (const value of ["0", "0x0", "-1", "4294967296", "12;touch /tmp/pwn", "window-name"]) {
    assert.throws(() => parseArguments(["--window-id", value, ...valid.slice(2)]));
  }
  assert.throws(() => parseArguments(valid.slice(2)));
  assert.throws(() => parseArguments(valid.map((value) => value === ":1" ? "remote:1" : value)));
});

test("bounds task labels, artifact output, duration and frame rate", () => {
  assert.equal(parseArguments([...valid, "--duration", "2100"]).durationS, 2100);
  for (const extra of [["--duration", "2101"], ["--duration", "0"], ["--fps", "31"], ["--fps", "1.5"]]) {
    assert.throws(() => parseArguments([...valid, ...extra]));
  }
  for (const output of ["/", "relative/path"]) assert.throws(() => parseArguments(valid.map((value) => value.startsWith("/tmp/") ? output : value)));
  assert.throws(() => parseArguments([...valid, "--fps"]));
  assert.throws(() => parseArguments([...valid, "--output", "/tmp/duplicate"]));
  assert.throws(() => parseArguments([...valid, "--audio", "yes"]));
});

test("records the exact window with CPU H264, no audio, and refuses file overwrites", () => {
  const args = ffmpegArguments(parseArguments([...valid, "--duration", "25", "--fps", "10"]));
  assert.equal(args[args.indexOf("-window_id") + 1], "4660");
  assert.equal(args[args.indexOf("-i") + 1], ":1");
  assert.equal(args[args.indexOf("-t") + 1], "25");
  assert.equal(args[args.indexOf("-framerate") + 1], "10");
  assert.equal(args[args.indexOf("-c:v") + 1], "libx264");
  assert.ok(args.includes("-n"));
  assert.ok(args.includes("-an"));
  assert.ok(!args.includes("-y"));
  assert.equal(args.at(-1), "/tmp/new-dsh-task-01/dsh-live.mp4");
});

test("positive-frame readiness waits for its persisted report and emits exactly once", async () => {
  const report = { taskId: "task-01", windowId: 1234, status: "recording", framesEncoded: 0,
    firstEncoderProgressAtMs: null, stopRequested: false };
  const lines = []; let saveCount = 0, completeWrite;
  const observer = createEncoderFrameObserver(report, {
    save: () => { saveCount++; return new Promise((resolve) => { completeWrite = resolve; }); },
    emit: (line) => lines.push(line), onError: (error) => { throw error; }, now: () => 4567,
  });
  for (const count of [0, -1, NaN, 1.5]) observer(count);
  assert.equal(saveCount, 0);
  observer(1); observer(2); observer(2);
  assert.equal(saveCount, 1);
  assert.equal(lines.length, 0);
  completeWrite(); await Promise.resolve();
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(RECORDING_READY_MARKER));
  assert.deepEqual(JSON.parse(lines[0].slice(RECORDING_READY_MARKER.length)), {
    taskId: "task-01", windowId: 1234, firstEncoderProgressAtMs: 4567, framesEncoded: 1,
  });
  assert.equal(report.framesEncoded, 2);
});

test("readiness is suppressed on cancellation, process closure, and failed persistence", async () => {
  for (const mode of ["cancelled", "closed", "io-failure"]) {
    const report = { taskId: "task-01", windowId: 1234, status: "recording", framesEncoded: 0,
      firstEncoderProgressAtMs: null, stopRequested: mode === "cancelled" };
    const lines = [], errors = [];
    const observer = createEncoderFrameObserver(report, {
      save: async () => { if (mode === "io-failure") throw new Error("write failed"); },
      emit: (line) => lines.push(line), onError: (error) => errors.push(error), isActive: () => mode !== "closed",
    });
    observer(1); await Promise.resolve(); await Promise.resolve();
    assert.equal(lines.length, 0);
    assert.equal(errors.length, mode === "io-failure" ? 1 : 0);
  }
});

test("serialized snapshots prevent an initial/readiness write from overwriting final status", async () => {
  const values = [], releases = [];
  const writer = createSerializedReportWriter((value) => {
    values.push(JSON.parse(value)); return new Promise((resolve) => releases.push(resolve));
  });
  const report = { status: "recording", framesEncoded: 1 };
  const first = writer(report);
  report.status = "recorded"; report.framesEncoded = 20;
  const final = writer(report);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(values, [{ status: "recording", framesEncoded: 1 }]);
  releases.shift()(); await first; await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(values.at(-1), { status: "recorded", framesEncoded: 20 });
  releases.shift()(); await final;
});
