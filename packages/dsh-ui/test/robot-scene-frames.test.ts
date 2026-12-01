import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { Group, Points, type PerspectiveCamera, type Scene } from "three";
import { RobotScene, DEFAULT_SCENE_LAYERS } from "../src/client/robot-scene.js";
import type { PointCloudSource } from "../src/types.js";

const rendered = vi.hoisted(() => ({ scene: undefined as Scene | undefined, camera: undefined as PerspectiveCamera | undefined, onOrbitStart: undefined as (() => void) | undefined }));
vi.mock("three", async (original) => ({ ...await original<typeof import("three")>(), WebGLRenderer: class {
  domElement = document.createElement("canvas");
  setPixelRatio() {} setSize() {} dispose() {}
  render(scene: Scene, camera: PerspectiveCamera) { rendered.scene = scene; rendered.camera = camera; }
} }));
vi.mock("three/examples/jsm/controls/OrbitControls.js", async () => {
  const { Vector3 } = await import("three");
  return { OrbitControls: class { target = new Vector3(); addEventListener(event: string, callback: () => void) { if (event === "start") rendered.onOrbitStart = callback; } update() {} dispose() {} } };
});

const source = (url: string, frame: string): PointCloudSource => ({ url, frame, pointCount: 2, hasColor: false, mediaType: "application/vnd.clawspine.pointcloud" });
const groups = (): Group[] => rendered.scene!.children.filter((child): child is Group => child instanceof Group);
let scene: RobotScene | undefined;
beforeEach(() => {
  const { document } = parseHTML("<!doctype html><html><body><div id='scene'></div></body></html>");
  vi.stubGlobal("document", document);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1)); vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Float32Array([20, 30, 1, 22, 32, 3]).buffer)));
  scene = new RobotScene(document.getElementById("scene")!);
});
afterEach(() => { scene?.dispose(); scene = undefined; vi.unstubAllGlobals(); });

describe("3D cloud frame boundaries", () => {
  it("hides world overlays in optical mode, preserves raw positions, restores them on world reconnect", async () => {
    scene!.setPose({ x: 10, y: 20, z: 1, frame: "world" });
    scene!.setPointCloud(source("/world", "world"));
    await vi.waitFor(() => expect(rendered.scene!.children.some((child) => child instanceof Points)).toBe(true));
    // Grid, model root, anchors, trajectory, measured pose marker.
    expect(groups().map((group) => group.visible)).toEqual([true, true, true, true, true]);
    const points = rendered.scene!.children.find((child) => child instanceof Points) as Points;
    expect(Array.from(points.geometry.getAttribute("position").array).slice(0, 3)).toEqual([20, 30, 1]);
    expect(rendered.camera!.position.distanceTo({ x: 21, y: 31, z: 2 } as never)).toBeLessThan(20);

    scene!.setPointCloud(source("/optical", "camera-optical"));
    scene!.setLayers(DEFAULT_SCENE_LAYERS);
    scene!.setPose({ x: 12, y: 25, z: 1, frame: "world" });
    await vi.waitFor(() => expect(Array.from(points.geometry.getAttribute("position").array).slice(0, 3)).toEqual([1, -20, -30]));
    expect(groups().map((group) => group.visible)).toEqual([false, false, false, false, false]);

    scene!.setPointCloud(undefined);
    expect(groups().map((group) => group.visible)).toEqual([true, true, true, true, true]);
    scene!.setPointCloud(source("/world-new", "world"));
    await vi.waitFor(() => expect(Array.from(points.geometry.getAttribute("position").array).slice(0, 3)).toEqual([20, 30, 1]));
    expect(groups().map((group) => group.visible)).toEqual([true, true, true, true, true]);
  });

  it("re-evaluates pose-frame changes and remounted local scenes without guessing a transform", async () => {
    scene!.setPointCloud(source("/odom", "odom"));
    scene!.setPose({ x: 1, y: 2, frame: "world" });
    expect(groups().every((group) => !group.visible)).toBe(true);
    scene!.setPose({ x: 1, y: 2, frame: "odom" });
    expect(groups().every((group) => group.visible)).toBe(true);
    scene!.dispose();
    scene = new RobotScene(document.getElementById("scene")!);
    scene.setPose({ x: 1, y: 2, frame: "world" });
    scene.setPointCloud(source("/optical-remount", "camera-optical"));
    scene.setLayers(DEFAULT_SCENE_LAYERS);
    expect(groups().every((group) => !group.visible)).toBe(true);
  });

  it("uses the exposure camera direction for first framing, but never overwrites a user's orbit on later frames", async () => {
    scene!.setPose({ x: 20, y: 30, frame: "world" });
    scene!.setPointCloud({ ...source("/camera-side", "world"), cameraPose: { frame: "world", convention: "ros-optical",
      position: { x: 19, y: 30, z: 1 }, orientation: { x: -.5, y: .5, z: -.5, w: .5 } } });
    await vi.waitFor(() => expect(rendered.scene!.children.some((child) => child instanceof Points)).toBe(true));
    expect(rendered.camera!.position.x).toBeLessThan(21);
    rendered.camera!.position.set(7, 8, 9); rendered.onOrbitStart!();
    scene!.setPointCloud(source("/updated", "world"));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(rendered.camera!.position.toArray()).toEqual([7, 8, 9]);
  });

  it("discards a delayed world payload when switching to optical coordinates even at the same URL", async () => {
    const pending: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve))));
    scene!.setPose({ x: 10, y: 20, frame: "world" });
    scene!.setPointCloud(source("/stable", "world"));
    scene!.setPointCloud(source("/stable", "camera-optical"));
    expect(pending).toHaveLength(2);
    pending[0]!(new Response(new Float32Array([20, 30, 1, 22, 32, 3]).buffer));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(rendered.scene!.children.some((child) => child instanceof Points)).toBe(false);
    expect(groups().every((group) => !group.visible)).toBe(true);
    pending[1]!(new Response(new Float32Array([1, 2, 3, 4, 5, 6]).buffer));
    await vi.waitFor(() => expect(rendered.scene!.children.some((child) => child instanceof Points)).toBe(true));
    const points = rendered.scene!.children.find((child) => child instanceof Points) as Points;
    expect(Array.from(points.geometry.getAttribute("position").array)).toEqual([3, -1, -2, 6, -4, -5]);
  });
});
