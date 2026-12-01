import { readFile, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ManipulationExecutionReceipt } from "@clawspine/hr-manipulation";
import { ARENA_PROTOCOL, type ArenaAdmission, type ArenaBackendDescription, type ArenaBackendPort,
  type ArenaControl, type ArenaEpisodeIdentity, type ArenaEpisodeStatus, type ArenaFrame,
  type ArenaPhysicalDrain, type ArenaSnapshot } from "./backend-port.js";
import { arenaAuthoredSceneContext } from "./scene-grounding.js";
import { monotonicNowMs, validateCaptureClock, validateDescriptionClock } from "./monotonic-clock.js";

/** Loopback-only, authenticated, bounded transport; never follows redirects. */
export class HttpArenaBackend implements ArenaBackendPort {
  #token = "";
  #description: ArenaBackendDescription | undefined;
  readonly #controller = new AbortController();
  constructor(readonly baseURL: string, readonly tokenFile: string) {
    const url = new URL(baseURL);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new Error("ARENA_BACKEND_MUST_BE_AUTHENTICATED_LOOPBACK");
    }
  }
  async connect(signal: AbortSignal): Promise<ArenaBackendDescription> {
    const info = await stat(this.tokenFile);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 1024) throw new Error("ARENA_TOKEN_FILE_INSECURE");
    this.#token = (await readFile(this.tokenFile, "utf8")).trim();
    if (!/^[a-zA-Z0-9_-]{32,256}$/u.test(this.#token)) throw new Error("ARENA_TOKEN_INVALID");
    return this.refreshDescription(signal);
  }
  async refreshDescription(signal: AbortSignal): Promise<ArenaBackendDescription> {
    const requestedAt = monotonicNowMs();
    const description = await this.#json<ArenaBackendDescription>("/v1/describe", undefined, signal);
    const receivedAt = monotonicNowMs();
    if (description.protocol !== ARENA_PROTOCOL || description.jointNames.length !== 43
      || new Set(description.jointNames).size !== 43 || description.policy.executionMode !== "live"
      || !/^[a-f0-9]{64}$/u.test(description.policy.checkpointSha256)
      || !Array.isArray(description.goals) || description.goals.length === 0) throw new Error("ARENA_DESCRIPTION_INVALID");
    // Reject mislabeled scene provenance before replacing the last trusted
    // description used by telemetry or a later admission.
    arenaAuthoredSceneContext(description);
    validateDescriptionClock(description.clock, requestedAt, receivedAt, this.#description?.clock.clockId);
    this.#description = structuredClone(description);
    return this.describe();
  }
  describe(): ArenaBackendDescription {
    if (!this.#description) throw new Error("ARENA_NOT_CONNECTED");
    return structuredClone(this.#description);
  }
  async observe(signal: AbortSignal): Promise<ArenaSnapshot> {
    const value = await this.#json<ArenaSnapshot>("/v1/observe", undefined, signal);
    if (value.robotId !== this.describe().robotId || Object.keys(value.joints).length !== 43
      || !Number.isSafeInteger(value.capturedAtMs) || !Number.isFinite(value.simTimeS)) throw new Error("ARENA_SNAPSHOT_INVALID");
    validateCaptureClock(value.clock, this.describe().clock.clockId);
    return value;
  }
  async readFrame(kind: ArenaFrame["kind"], signal: AbortSignal): Promise<ArenaFrame> {
    const response = await this.#request(`/v1/frame?kind=${kind}`, undefined, signal);
    const numeric = (name: string): number => {
      const value = response.headers.get(name);
      if (value === null || !Number.isFinite(Number(value))) throw new Error(`ARENA_FRAME_HEADER_MISSING:${name}`);
      return Number(value);
    };
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > 16_777_216) throw new Error("ARENA_FRAME_SIZE_INVALID");
    const encoding = response.headers.get("x-frame-encoding") as ArenaFrame["encoding"];
    if (!["png", "rgb8", "rgba8", "32FC1", "16UC1"].includes(encoding)) throw new Error("ARENA_FRAME_ENCODING_INVALID");
    const clock = validateCaptureClock({ kind: response.headers.get("x-frame-clock-kind"),
      clockId: response.headers.get("x-frame-clock-id"),
      capturedMonotonicMs: numeric("x-frame-captured-monotonic-ms") }, this.describe().clock.clockId);
    return { kind, bytes, encoding, sequence: numeric("x-frame-sequence"), capturedAtMs: numeric("x-frame-captured-at-ms"),
      clock,
      width: numeric("x-frame-width"), height: numeric("x-frame-height"), frame: response.headers.get("x-frame-id") ?? kind,
      ...(response.headers.has("x-frame-sim-time-s") ? { simTimeS: numeric("x-frame-sim-time-s") } : {}),
      ...(response.headers.has("x-frame-episode-id") ? { episodeId: response.headers.get("x-frame-episode-id")! } : {}),
    };
  }
  admit(admission: ArenaAdmission, signal: AbortSignal): Promise<ArenaEpisodeStatus> {
    return this.#json("/v1/admit", admission, signal);
  }
  control(message: ArenaControl): Promise<ArenaEpisodeStatus> { return this.#json("/v1/control", message); }
  async drain(identity: ArenaEpisodeIdentity): Promise<ArenaPhysicalDrain> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try { return await this.#json("/v1/drain", { identity }); }
      catch (error) { if (!(error instanceof ArenaHttpError && error.status === 409)) throw error; }
      await delay(100, undefined, { signal: this.#controller.signal });
    }
    throw new Error("ARENA_PHYSICAL_DRAIN_TIMEOUT");
  }
  acknowledgeCoreRelease(identity: ArenaEpisodeIdentity, options: { signal: AbortSignal; deadlineMs: number }): Promise<ManipulationExecutionReceipt> {
    return this.#json("/v1/acknowledge-core-release", { identity },
      AbortSignal.any([options.signal, AbortSignal.timeout(Math.max(1, options.deadlineMs - Date.now()))]));
  }
  subscribeTelemetry(_listener: (snapshot: ArenaSnapshot) => void): () => void { return () => undefined; }
  async close(): Promise<void> { this.#controller.abort(); this.#token = ""; }
  async #json<T>(path: string, value?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.#request(path, value, signal);
    const body = await response.text();
    if (body.length > 2_097_152) throw new Error("ARENA_JSON_RESPONSE_TOO_LARGE");
    return JSON.parse(body) as T;
  }
  async #request(path: string, value?: unknown, signal?: AbortSignal): Promise<Response> {
    const response = await fetch(new URL(path, this.baseURL), {
      method: value === undefined ? "GET" : "POST", redirect: "error",
      headers: { authorization: `Bearer ${this.#token}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      signal: AbortSignal.any([this.#controller.signal, AbortSignal.timeout(2_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      throw await arenaResponseError(response, path);
    }
    return response;
  }
}
export class ArenaHttpError extends Error {
  constructor(readonly status: number, readonly path: string, readonly hint?: string) {
    super(`ARENA_HTTP_${status}: ${path}${hint ? `: ${hint}` : ""}`);
  }
}

// Only exact, known controller messages may cross the model boundary. Never
// expose arbitrary backend text (which can include paths, source or credentials).
const validationHints = new Map<string, string>([
  ["reflex durationMs must be a positive multiple of 20 ms",
    "durationMs must be a positive multiple of 20 ms; use e.g. 240 or 260 instead of 250. Read current controller timing before retrying."],
  ["whole_body durationMs must match the native 20 ms control tick",
    "durationMs must be a positive multiple of 20 ms; read current controller timing before retrying."],
  ["whole_body durationMs must be a positive integer", "durationMs must be a positive integer."],
  ["reflex duration exceeds configured experiment limit", "durationMs exceeds the controller limit; read current controller timing before retrying."],
  ["whole_body duration exceeds configured experiment limit", "durationMs exceeds the controller limit; read current controller timing before retrying."],
]);
const jointHints = new Map<string, string>([
  ["whole_body target exceeds configured joint interpolation speed: ",
    "Joint target exceeds configured interpolation speed; read measured joints and controller limits, then use a longer or intermediate segment."],
  ["whole_body target outside actual robot joint limits: ",
    "Joint target is outside actual robot limits; read current joint limits and revise the target."],
]);

/** Preserve HTTP status/path while exposing only bounded, allowlisted guidance. */
export async function arenaResponseError(response: Response, path: string): Promise<ArenaHttpError> {
  let hint: string | undefined;
  if (response.status === 400 && response.body) {
    const reader = response.body.getReader();
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) return new ArenaHttpError(response.status, path);
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const error = body && typeof body === "object" && "error" in body ? body.error : undefined;
      if (typeof error === "string") {
        hint = validationHints.get(error);
        for (const [prefix, guidance] of jointHints) {
          // Validate the entire suffix, but do not echo the backend's joint name.
          if (error.startsWith(prefix) && /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(error.slice(prefix.length))) hint = guidance;
        }
      }
    } catch { /* Malformed, interrupted or unknown payload: retain status/path only. */ }
    finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  } else { await response.body?.cancel().catch(() => undefined); }
  return new ArenaHttpError(response.status, path, hint);
}
