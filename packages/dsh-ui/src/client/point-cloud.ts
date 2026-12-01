import type { PointCloudSource } from "../types.js";

export const MAX_POINT_CLOUD_POINTS = 250_000;

/** Never overlay unrelated local coordinates on a world-pose robot. */
export function pointCloudSharesPoseFrame(source: PointCloudSource | undefined, poseFrame?: string): boolean {
  if (source === undefined) return true;
  if (source.frame === "camera-optical" || source.frame === undefined) return false;
  return source.frame === (poseFrame ?? "world");
}

export function pointCloudBounds(positions: Float32Array): { center: readonly [number, number, number]; radius: number } {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < positions.length; index++) {
    const axis = index % 3;
    min[axis] = Math.min(min[axis]!, positions[index]!);
    max[axis] = Math.max(max[axis]!, positions[index]!);
  }
  if (positions.length === 0) return { center: [0, 0, 0], radius: 0 };
  return { center: [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2],
    radius: Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!) / 2 };
}

/** Sensor-only view rotates axes, never invents a camera-to-world transform. */
export function pointCloudScenePositions(positions: Float32Array, frame?: string): Float32Array {
  if (frame !== "camera-optical") return positions;
  const result = new Float32Array(positions.length);
  for (let index = 0; index < positions.length; index += 3) {
    result[index] = positions[index + 2]!;
    result[index + 1] = -positions[index]!;
    result[index + 2] = -positions[index + 1]!;
  }
  return result;
}

/** Exact wire layout: XYZ little-endian float32 followed by optional sensor RGB. */
export function decodePointCloud(buffer: ArrayBuffer, source: PointCloudSource): {
  count: number; positions: Float32Array; colors?: Uint8Array;
} {
  const count = source.pointCount;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_POINT_CLOUD_POINTS) throw new Error("Invalid point cloud count");
  if (buffer.byteLength !== count * (source.hasColor ? 15 : 12)) throw new Error("Point cloud payload length disagrees with metadata");
  const view = new DataView(buffer);
  const positions = new Float32Array(count * 3);
  for (let index = 0; index < positions.length; index++) {
    const value = view.getFloat32(index * 4, true);
    if (!Number.isFinite(value)) throw new Error("Point cloud contains non-finite coordinates");
    positions[index] = value;
  }
  return { count, positions, ...(source.hasColor ? { colors: new Uint8Array(buffer, count * 12, count * 3) } : {}) };
}

/** One fetch in flight and one latest pending frame; camera-rate offers cannot starve slow links. */
export class PointCloudFrameBuffer {
  #wanted: PointCloudSource | undefined;
  #attempted: string | undefined;
  #loading: AbortController | undefined;
  #disposed = false;
  constructor(
    readonly load: (source: PointCloudSource, signal: AbortSignal) => Promise<ArrayBuffer>,
    readonly loaded: (buffer: ArrayBuffer, source: PointCloudSource) => void,
    readonly failed: (reason: string) => void,
  ) {}
  offer(source: PointCloudSource | undefined): void {
    if (this.#disposed) return;
    this.#wanted = source;
    if (!source) { this.#loading?.abort(); this.#loading = undefined; this.#attempted = undefined; return; }
    this.#pump();
  }
  dispose(): void { this.#disposed = true; this.#wanted = undefined; this.#loading?.abort(); }
  #pump(): void {
    const source = this.#wanted;
    if (!source || this.#disposed || this.#loading || this.#attempted === source.url) return;
    const controller = new AbortController();
    this.#loading = controller; this.#attempted = source.url;
    void this.load(source, controller.signal).then((buffer) => {
      if (!controller.signal.aborted && !this.#disposed) this.loaded(buffer, source);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && !this.#disposed) this.failed(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (this.#loading === controller) this.#loading = undefined;
      this.#pump();
    });
  }
}
