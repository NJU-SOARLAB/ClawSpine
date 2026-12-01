import type { RobotMediaKind, RobotMediaSource } from "../types.js";

export interface DecodedCameraImage {
  readonly url: string;
  /** Release the browser-owned blob, never the Host's opaque source lease. */
  dispose(): void;
}
export interface CameraFramePresentation {
  readonly media: readonly RobotMediaSource[];
  readonly errors: Readonly<Partial<Record<RobotMediaKind, string>>>;
}
interface Slot {
  wanted: RobotMediaSource;
  wantedKey: string;
  attemptedKey?: string;
  current?: { source: RobotMediaSource; image: DecodedCameraImage };
  loading?: AbortController;
  error?: string;
}
const KINDS: readonly RobotMediaKind[] = ["rgb", "depth", "third-person"];
const key = (source: RobotMediaSource): string => JSON.stringify([
  source.url, source.sequence, source.episodeId, source.capturedAtMs, source.simTimeS,
]);

/**
 * At most one load and one latest pending source per camera. Replacing src on
 * every telemetry tick can perpetually cancel a slower image load. More
 * importantly, a received timestamp is not evidence that new pixels decoded.
 */
export class CameraFrameBuffer {
  readonly #slots = new Map<RobotMediaKind, Slot>();
  #disposed = false;
  constructor(
    readonly load: (source: RobotMediaSource, signal: AbortSignal) => Promise<DecodedCameraImage>,
    readonly changed: (presentation: CameraFramePresentation) => void,
  ) {}

  offer(sources: readonly RobotMediaSource[]): void {
    if (this.#disposed) return;
    const wanted = new Map(sources.filter((source) => KINDS.includes(source.kind)).map((source) => [source.kind, source]));
    for (const [kind, slot] of this.#slots) if (!wanted.has(kind)) {
      slot.loading?.abort(); slot.current?.image.dispose(); this.#slots.delete(kind);
    }
    for (const [kind, source] of wanted) {
      let slot = this.#slots.get(kind);
      if (!slot) { slot = { wanted: source, wantedKey: key(source) }; this.#slots.set(kind, slot); }
      else { slot.wanted = source; slot.wantedKey = key(source); }
      this.#pump(kind, slot);
    }
    this.#publish();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const slot of this.#slots.values()) { slot.loading?.abort(); slot.current?.image.dispose(); }
    this.#slots.clear();
  }

  #pump(kind: RobotMediaKind, slot: Slot): void {
    if (this.#disposed || slot.loading || slot.attemptedKey === slot.wantedKey) return;
    const source = slot.wanted;
    const controller = new AbortController();
    slot.loading = controller;
    slot.attemptedKey = slot.wantedKey;
    void this.load(source, controller.signal).then((image) => {
      if (this.#disposed || controller.signal.aborted || this.#slots.get(kind) !== slot) { image.dispose(); return; }
      const previous = slot.current;
      slot.current = { source, image };
      delete slot.error;
      this.#publish();
      previous?.image.dispose();
    }, () => {
      if (!this.#disposed && !controller.signal.aborted && this.#slots.get(kind) === slot) {
        slot.error = "Image update failed; showing the last decoded frame, if available.";
        this.#publish();
      }
    }).finally(() => {
      if (slot.loading === controller) delete slot.loading;
      if (!this.#disposed && this.#slots.get(kind) === slot) this.#pump(kind, slot);
    });
  }

  #publish(): void {
    if (this.#disposed) return;
    const media: RobotMediaSource[] = [];
    const errors: Partial<Record<RobotMediaKind, string>> = {};
    for (const kind of KINDS) {
      const slot = this.#slots.get(kind);
      if (slot?.current) media.push({ ...slot.current.source, url: slot.current.image.url });
      if (slot?.error) errors[kind] = slot.error;
    }
    this.changed({ media, errors });
  }
}

/** Fetch each opaque URL once, then display its decoded, owned browser blob. */
export async function loadBrowserCameraFrame(source: RobotMediaSource, signal: AbortSignal): Promise<DecodedCameraImage> {
  const target = new URL(source.url, globalThis.location.href);
  if (target.origin !== globalThis.location.origin) throw new Error("Camera frame must be same-origin");
  const linked = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const response = await fetch(target, { signal: linked, cache: "no-store", credentials: "same-origin" });
  if (!response.ok) throw new Error("Camera frame fetch failed");
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
  const maximum = 16 * 1024 * 1024;
  const announced = Number(response.headers.get("content-length"));
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType ?? "") || announced > maximum) {
    await response.body?.cancel(); throw new Error("Camera frame media type/size invalid");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > maximum) throw new Error("Camera frame size invalid");
  linked.throwIfAborted();
  const url = URL.createObjectURL(new Blob([bytes], { type: mediaType! }));
  const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const abort = (): void => { image.src = ""; finish(new Error("Camera frame decode aborted")); };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        image.onload = image.onerror = null;
        linked.removeEventListener("abort", abort);
        error ? reject(error) : resolve();
      };
      image.onload = () => {
        if (typeof image.decode !== "function") { finish(); return; }
        void image.decode().then(() => finish(), () => finish(new Error("Camera frame decode failed")));
      };
      image.onerror = () => finish(new Error("Camera frame decode failed"));
      linked.addEventListener("abort", abort, { once: true });
      if (linked.aborted) { abort(); return; }
      image.src = url;
    });
    linked.throwIfAborted();
    return { url, dispose: () => URL.revokeObjectURL(url) };
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}
