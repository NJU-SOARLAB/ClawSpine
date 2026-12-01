import { afterEach, describe, expect, it, vi } from "vitest";
import { CameraFrameBuffer, loadBrowserCameraFrame, type CameraFramePresentation, type DecodedCameraImage } from "../src/client/camera-frame-buffer.js";
import type { RobotMediaSource } from "../src/types.js";

function frame(sequence: number, kind: RobotMediaSource["kind"] = "rgb"): RobotMediaSource {
  return { kind, url: `/clawspine/media/frame-${kind}-${sequence}`, mediaType: "image/png", capturedAtMs: sequence * 1000,
    sequence, simTimeS: sequence * 0.02, episodeId: "episode-1", width: 640, height: 480 };
}
function decoded(name: string): DecodedCameraImage { return { url: `blob:${name}`, dispose: vi.fn() }; }
async function settle(): Promise<void> { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
function harness() {
  const pending: Array<{ source: RobotMediaSource; signal: AbortSignal; resolve: (image: DecodedCameraImage) => void; reject: (error: Error) => void }> = [];
  const snapshots: CameraFramePresentation[] = [];
  const buffer = new CameraFrameBuffer((source, signal) => new Promise((resolve, reject) => pending.push({ source, signal, resolve, reject })),
    (snapshot) => snapshots.push(snapshot));
  return { buffer, pending, snapshots, latest: () => snapshots.at(-1)! };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("decoded camera presentation backpressure", () => {
  it("does not starve a slow image loader when telemetry keeps delivering newer URLs", async () => {
    const value = harness();
    value.buffer.offer([frame(1)]); value.buffer.offer([frame(2)]); value.buffer.offer([frame(3)]);
    expect(value.pending.map((request) => request.source.sequence)).toEqual([1]);
    expect(value.pending[0]!.signal.aborted).toBe(false);
    expect(value.latest().media).toEqual([]);
    const first = decoded("first"); value.pending[0]!.resolve(first); await settle();
    expect(value.latest().media[0]).toMatchObject({ url: "blob:first", sequence: 1, capturedAtMs: 1000, simTimeS: 0.02 });
    expect(value.pending.map((request) => request.source.sequence)).toEqual([1, 3]);
    expect(first.dispose).not.toHaveBeenCalled();
    value.pending[1]!.resolve(decoded("latest")); await settle();
    expect(value.latest().media[0]).toMatchObject({ url: "blob:latest", sequence: 3, capturedAtMs: 3000 });
    expect(first.dispose).toHaveBeenCalledOnce(); value.buffer.dispose();
  });

  it("keeps pixels and metadata of the last successful decode together when a new image fails", async () => {
    const value = harness(); value.buffer.offer([frame(1)]);
    const first = decoded("first"); value.pending[0]!.resolve(first); await settle();
    value.buffer.offer([frame(2)]); value.pending[1]!.reject(new Error("fetch/decode failed")); await settle();
    expect(value.latest().media[0]).toMatchObject({ url: "blob:first", sequence: 1, capturedAtMs: 1000 });
    expect(value.latest().errors.rgb).toContain("last decoded frame");
    expect(first.dispose).not.toHaveBeenCalled();
    value.buffer.offer([frame(2)]); expect(value.pending).toHaveLength(2);
    value.buffer.offer([frame(3)]); value.pending[2]!.resolve(decoded("third")); await settle();
    expect(value.latest().errors.rgb).toBeUndefined(); value.buffer.dispose();
  });

  it("bounds parallelism independently for the actual first and third camera", async () => {
    const value = harness();
    value.buffer.offer([frame(1), frame(1, "third-person")]);
    for (let index = 2; index <= 100; index++) value.buffer.offer([frame(index), frame(index, "third-person")]);
    expect(value.pending).toHaveLength(2);
    value.pending[0]!.resolve(decoded("head")); value.pending[1]!.resolve(decoded("scene")); await settle();
    expect(value.pending).toHaveLength(4);
    expect(value.pending.slice(2).map((request) => request.source.sequence)).toEqual([100, 100]);
    value.buffer.dispose();
  });

  it("aborts on disposal/removal and disposes late decoded objects without publishing", async () => {
    const value = harness(); value.buffer.offer([frame(1)]);
    value.buffer.dispose();
    expect(value.pending[0]!.signal.aborted).toBe(true);
    const count = value.snapshots.length, late = decoded("late");
    value.pending[0]!.resolve(late); await settle();
    expect(late.dispose).toHaveBeenCalledOnce(); expect(value.snapshots).toHaveLength(count);
    const removed = harness(); removed.buffer.offer([frame(1)]);
    removed.pending[0]!.resolve(decoded("removed")); await settle();
    removed.buffer.offer([]); expect(removed.latest().media).toEqual([]); removed.buffer.dispose();
  });
});

describe("one-fetch decoded browser image delivery", () => {
  function browser() {
    const loaded: Array<{ image: { onload: (() => void) | null; onerror: (() => void) | null; decode?: () => Promise<void> }; url: string }> = [];
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) { if (url) loaded.push({ image: this, url }); }
    }
    vi.stubGlobal("location", { href: "http://127.0.0.1:37915/", origin: "http://127.0.0.1:37915" });
    vi.stubGlobal("Image", FakeImage);
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:owned-frame");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const fetch = vi.fn(async (_url: unknown, _options?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png", "content-length": "3" } }));
    vi.stubGlobal("fetch", fetch);
    return { loaded, create, revoke, fetch };
  }
  it("fetches no-store once, decodes the owned blob, and only then returns display pixels", async () => {
    const value = browser(); let ready = false;
    const pending = loadBrowserCameraFrame(frame(1), new AbortController().signal).then((image) => { ready = true; return image; });
    await vi.waitFor(() => expect(value.loaded).toHaveLength(1));
    expect(ready).toBe(false);
    expect(value.loaded[0]!.url).toBe("blob:owned-frame");
    expect(value.fetch).toHaveBeenCalledOnce();
    expect(value.fetch.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store", credentials: "same-origin" });
    let finishDecode!: () => void;
    value.loaded[0]!.image.decode = () => new Promise((resolve) => { finishDecode = resolve; });
    value.loaded[0]!.image.onload!();
    await settle(); expect(ready).toBe(false);
    finishDecode();
    const image = await pending;
    expect(image.url).toBe("blob:owned-frame"); expect(value.fetch).toHaveBeenCalledOnce();
    expect(value.revoke).not.toHaveBeenCalled(); image.dispose(); expect(value.revoke).toHaveBeenCalledWith("blob:owned-frame");
  });
  it("rejects failed decoding and foreign origins without leaking object URLs", async () => {
    const value = browser();
    const pending = loadBrowserCameraFrame(frame(1), new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow("decode failed");
    await vi.waitFor(() => expect(value.loaded).toHaveLength(1));
    value.loaded[0]!.image.onerror!(); await rejected;
    expect(value.revoke).toHaveBeenCalledWith("blob:owned-frame");
    await expect(loadBrowserCameraFrame({ ...frame(2), url: "https://foreign.example/frame.png" }, new AbortController().signal)).rejects.toThrow("same-origin");
    expect(value.fetch).toHaveBeenCalledOnce();
  });
  it("does not decode wrong-type responses or aborted requests", async () => {
    const value = browser();
    value.fetch.mockResolvedValueOnce(new Response("html", { headers: { "content-type": "text/html" } }));
    await expect(loadBrowserCameraFrame(frame(1), new AbortController().signal)).rejects.toThrow("media type/size");
    expect(value.create).not.toHaveBeenCalled();
    const abort = new AbortController();
    const pending = loadBrowserCameraFrame(frame(2), abort.signal);
    const rejected = expect(pending).rejects.toThrow("decode aborted");
    await vi.waitFor(() => expect(value.loaded).toHaveLength(1)); abort.abort(); await rejected;
    expect(value.revoke).toHaveBeenCalledWith("blob:owned-frame");
  });
});
