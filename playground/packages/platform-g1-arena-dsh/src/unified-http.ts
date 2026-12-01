import { lstat, readFile } from "node:fs/promises";
import { arenaResponseError } from "./http-backend.js";
import { monotonicNowMs, validateCaptureClock, validateDescriptionClock } from "./monotonic-clock.js";
import { UNIFIED_PROTOCOL, type ArenaEpisodeIdentity, type ArenaFrame, type SimAdmission, type SimBackend,
  type SimCameraOptions, type SimControl, type SimDescription, type SimDrain, type SimExecutionReceipt, type SimExecutionStatus, type SimSnapshot } from "./unified-contract.js";

/** A scene-neutral local body connection. Carries no task evaluator or task catalog. */
export class HttpUnifiedSimBackend implements SimBackend {
  #token = "";
  #description: SimDescription | undefined;
  readonly #controller = new AbortController();
  constructor(readonly baseURL: string, readonly tokenFile: string) {
    const url = new URL(baseURL);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("SIM_BACKEND_REQUIRES_LOOPBACK");
  }
  async connect(signal: AbortSignal, options: { acceptRestartedClock?: boolean } = {}): Promise<SimDescription> {
    const info = await lstat(this.tokenFile);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 1024) throw new Error("SIM_TOKEN_FILE_INSECURE");
    this.#token = (await readFile(this.tokenFile, "utf8")).trim();
    if (!/^[a-zA-Z0-9_-]{32,256}$/u.test(this.#token)) throw new Error("SIM_TOKEN_INVALID");
    const before = monotonicNowMs();
    const value = await this.json<SimDescription>("/v1/describe", undefined, signal);
    if (value.protocol !== UNIFIED_PROTOCOL || !Array.isArray(value.jointNames) || !value.jointNames.length
      || value.jointNames.some(name => typeof name !== "string" || !name.trim()) || new Set(value.jointNames).size !== value.jointNames.length
      || !Array.isArray(value.skills) || value.skills.length !== 2 || !value.skills.includes("navigate")
      || !(value.skills.includes("manipulate") !== value.skills.includes("whole_body"))
      || !validModeProvenance(value)
      || !value.scene || typeof value.scene !== "object" || "goals" in value) throw new Error("SIM_DESCRIPTION_INVALID");
    validateDescriptionClock(value.clock, before, monotonicNowMs(), options.acceptRestartedClock ? undefined : this.#description?.clock.clockId);
    this.#description = structuredClone(value);
    return this.describe();
  }
  describe(): SimDescription {
    if (!this.#description) throw new Error("SIM_NOT_CONNECTED");
    return structuredClone(this.#description);
  }
  async observe(signal: AbortSignal): Promise<SimSnapshot> {
    const value = await this.json<SimSnapshot>("/v1/observe", undefined, signal);
    if (value.robotId !== this.describe().robotId || !value.joints || Object.keys(value.joints).length !== this.describe().jointNames.length
      || !Number.isSafeInteger(value.capturedAtMs) || !Number.isSafeInteger(value.sequence)
      || !Number.isFinite(value.simTimeS) || !Array.isArray(value.streams)) throw new Error("SIM_SNAPSHOT_INVALID");
    if (this.describe().jointNames.some(name => !(name in value.joints))) throw new Error("SIM_JOINT_NAMES_CHANGED");
    for (const joint of Object.values(value.joints)) if (!Number.isFinite(joint.position) || !Number.isFinite(joint.velocity)) throw new Error("SIM_JOINT_MEASUREMENT_INVALID");
    validateCaptureClock(value.clock, this.describe().clock.clockId);
    return value;
  }
  async readFrame(kind: ArenaFrame["kind"], signal: AbortSignal, options: SimCameraOptions = {}): Promise<ArenaFrame> {
    if (!["rgb", "depth", "third_person"].includes(kind)) throw new Error("SIM_FRAME_KIND_INVALID");
    if (options.eye !== undefined && !["left", "right"].includes(options.eye)
      || options.resolution !== undefined && !["half", "full"].includes(options.resolution)) throw new Error("SIM_CAMERA_SELECTOR_INVALID");
    const query = new URLSearchParams({ kind, ...options });
    const response = await this.request(`/v1/frame?${query}`, undefined, signal);
    const numeric = (name: string) => { const text = response.headers.get(name);
      if (text === null || !Number.isFinite(Number(text))) throw new Error(`SIM_FRAME_HEADER_MISSING:${name}`); return Number(text); };
    const bytes = await boundedBytes(response, 16_777_216);
    const encoding = response.headers.get("x-frame-encoding") as ArenaFrame["encoding"];
    if (!["png", "rgb8", "rgba8", "32FC1", "16UC1"].includes(encoding)) throw new Error("SIM_FRAME_ENCODING_INVALID");
    const clock = validateCaptureClock({ kind: response.headers.get("x-frame-clock-kind"), clockId: response.headers.get("x-frame-clock-id"),
      capturedMonotonicMs: numeric("x-frame-captured-monotonic-ms") }, this.describe().clock.clockId);
    const width = numeric("x-frame-width"), height = numeric("x-frame-height"), sequence = numeric("x-frame-sequence");
    if (![width, height, sequence].every(Number.isSafeInteger) || width < 1 || height < 1 || width > 8192 || height > 8192 || sequence < 0) throw new Error("SIM_FRAME_DIMENSIONS_INVALID");
    return { kind, bytes, encoding, clock, sequence, capturedAtMs: numeric("x-frame-captured-at-ms"),
      width, height, frame: response.headers.get("x-frame-id") ?? kind,
      ...(response.headers.has("x-frame-sim-time-s") ? { simTimeS: numeric("x-frame-sim-time-s") } : {}),
      ...(response.headers.has("x-frame-episode-id") ? { episodeId: response.headers.get("x-frame-episode-id")! } : {}),
      ...(response.headers.has("x-frame-intrinsics") ? { intrinsics: JSON.parse(response.headers.get("x-frame-intrinsics")!) } : {}),
      ...(response.headers.has("x-frame-camera-pose") ? { cameraPose: JSON.parse(response.headers.get("x-frame-camera-pose")!) } : {}),
      ...(response.headers.has("x-frame-eye") ? { eye: response.headers.get("x-frame-eye") as "left" | "right" } : {}),
      ...(response.headers.has("x-frame-sensor-id") ? { sensorId: response.headers.get("x-frame-sensor-id")! } : {}),
      ...(response.headers.has("x-frame-resolution") ? { resolution: response.headers.get("x-frame-resolution") as "half" | "full" } : {}),
      ...(response.headers.has("x-frame-stereo-baseline-m") ? { stereoBaselineM: numeric("x-frame-stereo-baseline-m") } : {}),
      ...(response.headers.has("x-frame-fov") ? { fov: JSON.parse(response.headers.get("x-frame-fov")!) } : {}),
      ...(response.headers.has("x-frame-sampling") ? { sampling: response.headers.get("x-frame-sampling")! } : {}),
      ...(response.headers.has("x-frame-depth-source") ? { depthSource: response.headers.get("x-frame-depth-source")! } : {}) };
  }
  async execute(admission: SimAdmission, signal: AbortSignal): Promise<SimExecutionStatus> {
    return checkedStatus(await this.json("/v1/execute", admission, signal));
  }
  async control(control: SimControl): Promise<SimExecutionStatus> { return checkedStatus(await this.json("/v1/control", control)); }
  drain(identity: ArenaEpisodeIdentity): Promise<SimDrain> { return this.json("/v1/drain", { identity }); }
  acknowledgeCoreRelease(identity: ArenaEpisodeIdentity): Promise<SimExecutionReceipt> { return this.json("/v1/acknowledge-core-release", { identity }); }
  async close(): Promise<void> { this.#controller.abort(); this.#token = ""; }
  async json<T>(path: string, value?: unknown, signal?: AbortSignal): Promise<T> {
    return JSON.parse(new TextDecoder().decode(await boundedBytes(await this.request(path, value, signal), 2_097_152))) as T;
  }
  async request(path: string, value?: unknown, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(new URL(path, this.baseURL), { method: value === undefined ? "GET" : "POST", redirect: "error",
      headers: { authorization: `Bearer ${this.#token}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      signal: AbortSignal.any([this.#controller.signal, AbortSignal.timeout(2_000), ...(signal ? [signal] : [])]) });
    if (!response.ok) throw await arenaResponseError(response, path);
    return response;
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
/** Check the wire shape; controller-specific identity, limits and tuning belong to its plugin. */
function validModeProvenance(value: SimDescription): boolean {
  const policy = value.policy;
  if (!policy || policy.executionMode !== "live") return false;
  if (!value.skills.includes("whole_body")) {
    return value.jointNames.length === 43 && typeof policy.checkpointSha256 === "string" && /^[a-f0-9]{64}$/u.test(policy.checkpointSha256);
  }
  const capability = value.wholeBody;
  return "vlaRequired" in policy && policy.vlaRequired === false
    && [policy.provider, policy.model, policy.controller, policy.embodiment].every(item => typeof item === "string" && !!item.trim())
    && record(capability) && typeof capability.schema === "string" && !!capability.schema.trim()
    && Array.isArray(capability.jointNames) && capability.jointNames.every(name => typeof name === "string" && value.jointNames.includes(name));
}
function checkedStatus(value: unknown): SimExecutionStatus {
  const status = value as SimExecutionStatus;
  if (!status || !status.identity || !["active", "stopping", "stopped", "failed", "cancelled"].includes(status.state)) throw new Error("SIM_EXECUTION_STATUS_INVALID");
  return status;
}
async function boundedBytes(response: Response, maximum: number): Promise<Uint8Array> {
  if (!response.body) throw new Error("SIM_RESPONSE_EMPTY");
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
  while (true) { const { done, value } = await reader.read(); if (done) break;
    length += value.length; if (length > maximum) { await reader.cancel(); throw new Error("SIM_RESPONSE_TOO_LARGE"); } chunks.push(value); }
  if (!length) throw new Error("SIM_RESPONSE_EMPTY");
  const result = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; } return result;
}
