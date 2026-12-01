#!/usr/bin/env node
/** Window-only recording; does not drive a browser, robot, or task runner. */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const RECORDING_SCHEMA = "clawspine.dsh-window-recording.v1";
export const RECORDING_READY_MARKER = "CLAWSPINE_WINDOW_RECORDING_READY ";
export const HELP = `Record one explicitly selected DSH X11 window, including its visible camera panels.

node tools/vla_isaac/record_dsh_window.mjs \\
  --window-id 0x123456 --display :1 --task-id task-01 \\
  --output /absolute/new/artifact-directory --duration 900 --fps 15

Confirm the selected window contains DSH, the native Mission conversation, and
both real camera panels before recording. The directory must not already exist.
SIGINT/SIGTERM requests graceful encoder finalization; the helper never stops the
robot or marks a task successful. No desktop-wide recording or audio is enabled.
The video cap is 2100 seconds to cover pre-dispatch and final-stop footage around
an independently bounded 1800-second task; recording time grants no action time.
`;

export function parseArguments(args, environment = process.env) {
  const values = new Map();
  const allowed = new Set(["window-id", "display", "task-id", "output", "duration", "fps"]);
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]?.replace(/^--/, "");
    if (!args[index]?.startsWith("--") || !allowed.has(key) || values.has(key)
      || args[index + 1] === undefined) throw new Error("Unknown, duplicate, or incomplete recording option");
    values.set(key, args[index + 1]);
  }
  const windowText = values.get("window-id");
  if (!/^(?:0x[0-9a-fA-F]+|[1-9][0-9]*)$/.test(windowText ?? "")) {
    throw new Error("An explicit nonzero DSH window ID is required; desktop capture is not allowed");
  }
  const windowId = Number(windowText);
  if (!Number.isSafeInteger(windowId) || windowId <= 0 || windowId > 0xffffffff) throw new Error("Window ID out of range");
  const display = values.get("display") ?? environment.DISPLAY;
  if (!/^:[0-9]+(?:\.[0-9]+)?$/.test(display ?? "")) throw new Error("A local X11 display such as :1 is required");
  const taskId = values.get("task-id");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId ?? "")) throw new Error("A bounded task ID is required");
  const output = values.get("output");
  if (typeof output !== "string" || !isAbsolute(output) || resolve(output) === "/") throw new Error("An explicit new absolute artifact directory is required");
  const durationS = Number(values.get("duration") ?? "900");
  const fps = Number(values.get("fps") ?? "15");
  if (!Number.isSafeInteger(durationS) || durationS < 1 || durationS > 2100) throw new Error("Video duration must be 1 to 2100 seconds; this is not an action budget");
  if (!Number.isSafeInteger(fps) || fps < 1 || fps > 30) throw new Error("Frame rate must be 1 to 30 fps");
  return Object.freeze({ windowId, display, taskId, output: resolve(output), durationS, fps });
}

export function ffmpegArguments(options) {
  return ["-hide_banner", "-nostdin", "-n", "-loglevel", "warning", "-progress", "pipe:1", "-nostats",
    "-f", "x11grab", "-framerate", String(options.fps), "-window_id", String(options.windowId),
    "-draw_mouse", "1", "-i", options.display, "-t", String(options.durationS), "-an",
    "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast",
    "-crf", "22", "-pix_fmt", "yuv420p", "-movflags", "+frag_keyframe+empty_moov",
    "-f", "mp4", join(options.output, "dsh-live.mp4")];
}

/** Snapshot now, serialize writes, and allow a final failure report after I/O recovery. */
export function createSerializedReportWriter(write) {
  let pending = Promise.resolve();
  return (report) => {
    const serialized = `${JSON.stringify(report, null, 2)}\n`;
    pending = pending.catch(() => {}).then(() => write(serialized));
    return pending;
  };
}

/** Emit readiness once, only after an actual positive encoder count is persisted. */
export function createEncoderFrameObserver(report, { save, emit, onError, isActive = () => true, now = Date.now }) {
  return (frames) => {
    if (!Number.isSafeInteger(frames) || frames <= report.framesEncoded) return;
    report.framesEncoded = frames;
    if (report.firstEncoderProgressAtMs !== null) return;
    report.firstEncoderProgressAtMs = now();
    const marker = { taskId: report.taskId, windowId: report.windowId,
      firstEncoderProgressAtMs: report.firstEncoderProgressAtMs, framesEncoded: frames };
    void save().then(() => {
      if (isActive() && !report.stopRequested && report.status === "recording") {
        emit(`${RECORDING_READY_MARKER}${JSON.stringify(marker)}\n`);
      }
    }).catch(onError);
  };
}

function probeVideo(file, environment) {
  return new Promise((resolveProbe, reject) => {
    const child = spawn("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=codec_name,width,height,avg_frame_rate:format=duration,size", "-of", "json", file],
    { env: environment, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdout.on("data", (chunk) => { if (output.length < 64_000) output += chunk; });
    child.stderr.resume();
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error("Video probe failed");
        const result = JSON.parse(output);
        const stream = result.streams?.[0];
        const durationS = Number(result.format?.duration);
        if (!(durationS > 0) || !(stream?.width > 0) || !(stream?.height > 0)) throw new Error("Video contains no valid measured stream");
        resolveProbe({ durationS, width: stream.width, height: stream.height,
          codec: stream.codec_name, frameRate: stream.avg_frame_rate, bytes: Number(result.format?.size) });
      } catch (error) { reject(error); }
    });
  });
}

export async function recordWindow(options) {
  // mkdir without recursive is an atomic refusal to mix or overwrite recordings.
  await mkdir(options.output, { mode: 0o700 });
  const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", DISPLAY: options.display,
    ...(process.env.XAUTHORITY === undefined ? {} : { XAUTHORITY: process.env.XAUTHORITY }) };
  const args = ffmpegArguments(options);
  const report = { schema: RECORDING_SCHEMA, status: "recording", taskId: options.taskId,
    source: "actual-x11-window", windowId: options.windowId, display: options.display,
    requestedAtMs: Date.now(), firstEncoderProgressAtMs: null, endedAtMs: null,
    requestedFps: options.fps, maximumDurationS: options.durationS,
    video: "dsh-live.mp4", audio: false, framesEncoded: 0, stopRequested: false,
    physicalDemoAccepted: false, harnessAccepted: false,
    timingNote: "Wall times describe process/progress observation, not exact first-frame capture. Camera panels display their own measured capture/simulation timestamps.",
    acceptanceNote: "The video is observability only; external per-task physical/Core/Mission receipts determine success.",
    budgetNote: "The video cap includes pre-dispatch and final-stop footage. The outer task deadline is separate; recording duration grants no robot action time.",
  };
  const reportPath = join(options.output, "recording.json");
  const writeReport = createSerializedReportWriter((serialized) => writeFile(reportPath, serialized, { mode: 0o600 }));
  const save = () => writeReport(report);
  await save();
  const log = createWriteStream(join(options.output, "ffmpeg.log"), { flags: "wx", mode: 0o600 });
  const child = spawn("ffmpeg", args, { env: environment, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.pipe(log);
  let carry = "";
  let progressEnded = false;
  let forced = false;
  let logError;
  let closed = false;
  let frameReportWrite = Promise.resolve();
  let killTimer;
  const stop = () => {
    if (report.stopRequested) return;
    report.stopRequested = true;
    child.kill("SIGINT");
    killTimer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 15_000);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const deadline = setTimeout(stop, options.durationS * 1000 + 30_000);
  child.once("close", () => { closed = true; });
  const observeFrames = createEncoderFrameObserver(report, {
    save: () => { frameReportWrite = save(); return frameReportWrite; },
    emit: (line) => process.stdout.write(line), isActive: () => !closed,
    onError: (error) => { logError = error; if (!closed) stop(); },
  });
  log.once("error", (error) => { logError = error; stop(); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    carry += chunk;
    const lines = carry.split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("frame=")) {
        observeFrames(Number(line.slice(6)));
      }
      if (line === "progress=end") progressEnded = true;
    }
  });
  process.stdout.write(`Recording task=${options.taskId} window=${options.windowId} pid=${process.pid} output=${options.output}\n`);
  try {
    const exitCode = await new Promise((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolveExit(code));
    });
    await frameReportWrite;
    report.encoderExitCode = exitCode;
    report.encoderProgressEnded = progressEnded;
    if (logError !== undefined || forced || !progressEnded || report.framesEncoded < 1 || (exitCode !== 0 && !(exitCode === 255 && report.stopRequested))) {
      throw new Error("Encoder did not complete a valid bounded recording");
    }
    report.measuredVideo = await probeVideo(join(options.output, "dsh-live.mp4"), environment);
    report.status = "recorded";
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : "Unknown recording error";
  } finally {
    clearTimeout(deadline);
    clearTimeout(killTimer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    log.end();
    report.endedAtMs = Date.now();
    await save();
  }
  return report;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.slice(2).includes("--help")) process.stdout.write(HELP);
    else {
      const options = parseArguments(process.argv.slice(2));
      const report = await recordWindow(options);
      process.stdout.write(`${report.status}: ${join(options.output, "recording.json")}\n`);
      if (report.status !== "recorded") process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "Recording failed"}\n`);
    process.exitCode = 1;
  }
}
