import { describe, expect, it, vi } from "vitest";
import { decodePointCloud, pointCloudBounds, pointCloudSharesPoseFrame, pointCloudScenePositions, PointCloudFrameBuffer } from "../src/client/point-cloud.js";
import type { PointCloudSource } from "../src/types.js";
const source = (url: string, hasColor = false): PointCloudSource => ({ url, pointCount: 1, hasColor, frame: "world", mediaType: "application/vnd.clawspine.pointcloud" });
const frame = (): ArrayBuffer => new Float32Array([1.25, -2, .5]).buffer;

describe("real point cloud wire and presentation", () => {
  it("decodes exact little-endian XYZ and separate optional measured RGB", () => {
    expect([...decodePointCloud(frame(), source("/one")).positions]).toEqual([1.25, -2, .5]);
    const colored = new ArrayBuffer(15); new Uint8Array(colored).set(new Uint8Array(frame()));
    new Uint8Array(colored).set([20, 40, 60], 12);
    const result = decodePointCloud(colored, source("/one", true));
    expect([...result.colors!]).toEqual([20, 40, 60]);
  });
  it("does not draw truncated payloads, oversized counts, or nonfinite geometry", () => {
    expect(() => decodePointCloud(new ArrayBuffer(11), source("/bad"))).toThrow("length");
    expect(() => decodePointCloud(frame(), { ...source("/bad"), pointCount: 250001 })).toThrow("count");
    expect(() => decodePointCloud(new Float32Array([NaN, 0, 0]).buffer, source("/bad"))).toThrow("non-finite");
  });
  it("leaves world geometry untouched and rotates optical axes only for a labeled sensor-origin view", () => {
    const xyz = new Float32Array([1, 2, 3]);
    expect(pointCloudScenePositions(xyz, "world")).toBe(xyz);
    expect([...pointCloudScenePositions(xyz, "camera-optical")]).toEqual([3, -1, -2]);
  });
  it("does not mix unregistered local or optical points with world poses", () => {
    expect(pointCloudSharesPoseFrame(source("/world"), "world")).toBe(true);
    expect(pointCloudSharesPoseFrame({ ...source("/local"), frame: "camera-optical" }, "world")).toBe(false);
    expect(pointCloudSharesPoseFrame({ ...source("/local"), frame: "odom" }, "world")).toBe(false);
    expect(pointCloudSharesPoseFrame({ ...source("/local"), frame: "odom" }, "odom")).toBe(true);
    expect(pointCloudSharesPoseFrame(undefined, "world")).toBe(true);
  });
  it("frames only active measured vertices, not unused buffer capacity or an assumed robot origin", () => {
    expect(pointCloudBounds(new Float32Array([20, 30, -1, 22, 34, 3]))).toEqual({ center: [21, 32, 1], radius: 3 });
  });
  it("finishes a slow frame instead of canceling on each telemetry update, then fetches only the latest", async () => {
    const pending: Array<(buffer: ArrayBuffer) => void> = [];
    const signals: AbortSignal[] = [];
    const load = vi.fn((_source: PointCloudSource, signal: AbortSignal) => { signals.push(signal); return new Promise<ArrayBuffer>((resolve) => pending.push(resolve)); });
    const loaded = vi.fn(); const failed = vi.fn();
    const buffer = new PointCloudFrameBuffer(load, loaded, failed);
    buffer.offer(source("/one")); buffer.offer(source("/two")); buffer.offer(source("/three"));
    expect(load).toHaveBeenCalledTimes(1); expect(signals[0]!.aborted).toBe(false);
    pending[0]!(frame()); await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(load.mock.calls[1]![0].url).toBe("/three");
    pending[1]!(frame()); await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(2));
    expect(failed).not.toHaveBeenCalled(); buffer.dispose();
  });
  it("reports load errors and discards an old generation after reset", async () => {
    let finish!: (buffer: ArrayBuffer) => void;
    const load = vi.fn().mockImplementationOnce(() => new Promise<ArrayBuffer>((resolve) => { finish = resolve; })).mockRejectedValue(new Error("HTTP 410"));
    const loaded = vi.fn(); const failed = vi.fn();
    const buffer = new PointCloudFrameBuffer(load, loaded, failed);
    buffer.offer(source("/old")); buffer.offer(undefined); finish(frame());
    buffer.offer(source("/new")); await vi.waitFor(() => expect(failed).toHaveBeenCalledWith("HTTP 410"));
    expect(loaded).not.toHaveBeenCalled(); buffer.dispose();
  });
});
