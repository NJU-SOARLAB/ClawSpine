import {
  AmbientLight,
  Box3,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DirectionalLight,
  DynamicDrawUsage,
  EdgesGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  Quaternion,
  Raycaster,
  Scene,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { ColladaLoader } from "three/examples/jsm/loaders/ColladaLoader.js";
import URDFLoader, { type URDFRobot } from "urdf-loader";
import { decodePointCloud, pointCloudBounds, pointCloudSharesPoseFrame, pointCloudScenePositions, PointCloudFrameBuffer } from "./point-cloud.js";
import type {
  JointTelemetry,
  PointCloudSource,
  RobotModelRef,
  RobotPose,
  SpatialAnchorView,
} from "../types.js";

/**
 * Live 3D Robot View scene.
 *
 * Coordinate convention is ROS/URDF native Z-up: X forward, Y left, Z up. No
 * axis is swapped and no pose is synthesised — every transform in the scene
 * comes from published telemetry, and a value the robot has not reported leaves
 * its object hidden rather than parked at a plausible default.
 */

export type ModelStatus =
  | "absent"
  | "loading"
  | "ready"
  | "failed";

export interface RobotSceneStats {
  readonly modelStatus: ModelStatus;
  readonly modelReason?: string;
  readonly meshesLoaded: number;
  readonly meshesFailed: number;
  readonly meshesTotal: number;
  readonly jointsMatched: number;
  readonly jointsReported: number;
  readonly modelJoints: number;
  readonly points: number;
  readonly pointCloudStatus?: "absent" | "loading" | "ready" | "failed";
  readonly pointCloudReason?: string;
  readonly pointCloudFrame?: string;
  readonly coordinateMode?: "world" | "cloud-local";
  readonly anchors: number;
  readonly poseApplied: boolean;
  readonly orientationApplied: boolean;
}

export interface RobotSceneLayers {
  readonly model: boolean;
  readonly pointCloud: boolean;
  readonly anchors: boolean;
  readonly anchorLabels: boolean;
  readonly trajectory: boolean;
  readonly grid: boolean;
}

export const DEFAULT_SCENE_LAYERS: RobotSceneLayers = Object.freeze({
  model: true,
  pointCloud: true,
  anchors: true,
  anchorLabels: true,
  trajectory: true,
  grid: true,
});

export interface RobotSceneOptions {
  /** `tile` trades resolution and effects for a small always-mounted panel. */
  readonly variant?: "tile" | "full";
  readonly onStats?: (stats: RobotSceneStats) => void;
  readonly onAnchorPick?: (anchor: SpatialAnchorView) => void;
}

const MAX_TRAJECTORY_POINTS = 4_000;
const ANCHOR_CATEGORY_SIZE = new Map<string, readonly [number, number, number]>([
  ["person", [0.4, 0.4, 1.7]],
  ["furniture", [0.6, 0.6, 0.75]],
  ["vehicle", [2, 1, 1.5]],
  ["object", [0.18, 0.18, 0.18]],
]);
const DEFAULT_ANCHOR_SIZE: readonly [number, number, number] = [0.24, 0.24, 0.24];

function anchorSize(category: string | undefined): readonly [number, number, number] {
  if (category === undefined) return DEFAULT_ANCHOR_SIZE;
  return ANCHOR_CATEGORY_SIZE.get(category) ?? DEFAULT_ANCHOR_SIZE;
}

/** Stable hue per label so the same entity keeps its colour across frames. */
function anchorColor(label: string): Color {
  let hash = 0;
  for (let index = 0; index < label.length; index++) {
    hash = (label.charCodeAt(index) + ((hash << 5) - hash)) | 0;
  }
  const hue = ((hash % 360) + 360) % 360;
  return new Color().setHSL(hue / 360, 0.72, 0.58);
}

function anchorKey(anchors: readonly SpatialAnchorView[]): string {
  return anchors
    .map((anchor) => `${anchor.id}:${anchor.x.toFixed(3)},${anchor.y.toFixed(3)},${anchor.z.toFixed(3)}:${anchor.status ?? ""}`)
    .join("|");
}

function disposeTree(root: Object3D): void {
  root.traverse((child) => {
    const mesh = child as Partial<Mesh>;
    mesh.geometry?.dispose();
    const material = mesh.material;
    for (const entry of Array.isArray(material) ? material : material === undefined ? [] : [material]) {
      const map = (entry as Partial<MeshBasicMaterial>).map;
      map?.dispose();
      entry.dispose();
    }
  });
}

export class RobotScene {
  readonly #container: HTMLElement;
  readonly #variant: "tile" | "full";
  readonly #onStats: ((stats: RobotSceneStats) => void) | undefined;
  readonly #onAnchorPick: ((anchor: SpatialAnchorView) => void) | undefined;
  readonly #scene = new Scene();
  readonly #camera: PerspectiveCamera;
  readonly #renderer: WebGLRenderer;
  readonly #controls: OrbitControls | undefined;
  readonly #robotRoot = new Group();
  readonly #anchorGroup = new Group();
  readonly #trajectoryGroup = new Group();
  readonly #gridGroup = new Group();
  readonly #poseMarker: Group;
  readonly #resizeObserver: ResizeObserver;
  readonly #trajectory: Vector3[] = [];
  readonly #anchorMeshes = new Map<Mesh, SpatialAnchorView>();

  #layers: RobotSceneLayers = DEFAULT_SCENE_LAYERS;
  #lastJoints: readonly JointTelemetry[] = [];
  #robot: URDFRobot | undefined;
  #modelUrl: string | undefined;
  #modelRevision: string | undefined;
  #modelStatus: ModelStatus = "absent";
  #modelReason: string | undefined;
  #modelLoadToken = 0;
  #meshesLoaded = 0;
  #meshesFailed = 0;
  #meshesTotal = 0;
  #jointsMatched = 0;
  #jointsReported = 0;
  #points: Points | undefined;
  #pointCount = 0;
  #pointCloudStatus: "absent" | "loading" | "ready" | "failed" = "absent";
  #pointCloudReason: string | undefined;
  #pointCloudSource: PointCloudSource | undefined;
  #uploadedPointCloudSource: PointCloudSource | undefined;
  #cloudBounds: ReturnType<typeof pointCloudBounds> | undefined;
  #poseFrame: string | undefined;
  #viewAdjusted = false;
  #cloudFocused = false;
  readonly #pointCloudFrames = new PointCloudFrameBuffer(async (source, signal) => {
    const response = await fetch(source.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), cache: "no-store", credentials: "same-origin" });
    if (!response.ok) throw new Error(`Point cloud fetch failed: HTTP ${response.status}`);
    return response.arrayBuffer();
  }, (buffer, source) => {
    this.#uploadPointCloud(buffer, source);
    this.#pointCloudStatus = "ready";
    this.#pointCloudReason = undefined;
    this.#emitStats();
  }, (reason) => {
    this.#pointCloudStatus = "failed";
    this.#pointCloudReason = reason;
    this.#emitStats();
  });
  #anchorKey = "";
  #anchorCount = 0;
  #poseApplied = false;
  #orientationApplied = false;
  #rootHeightM = 0;
  #localView = false;
  #frameHandle: number | undefined;
  #renderRequested = true;
  #disposed = false;

  constructor(container: HTMLElement, options: RobotSceneOptions = {}) {
    this.#container = container;
    this.#variant = options.variant ?? "tile";
    this.#onStats = options.onStats;
    this.#onAnchorPick = options.onAnchorPick;

    const { width, height } = this.#measure();
    this.#scene.background = new Color(0x0b1017);

    this.#camera = new PerspectiveCamera(45, width / height, 0.02, 200);
    this.#camera.up.set(0, 0, 1);
    this.#camera.position.set(2.4, 1.9, 1.4);
    this.#camera.lookAt(0, 0, 0.8);

    this.#renderer = new WebGLRenderer({ antialias: this.#variant === "full", alpha: false });
    this.#renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio ?? 1, this.#variant === "full" ? 2 : 1.5));
    this.#renderer.setSize(width, height, false);
    const canvas = this.#renderer.domElement;
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.touchAction = "none";
    container.appendChild(canvas);

    this.#scene.add(new AmbientLight(0x9fb0c8, 1.9));
    const key = new DirectionalLight(0xdfe9f6, 2.4);
    key.position.set(3, 3, 5);
    this.#scene.add(key);
    const fill = new DirectionalLight(0x4d7fd0, 1.1);
    fill.position.set(-3, -2, 2.5);
    this.#scene.add(fill);

    this.#buildGrid();
    this.#poseMarker = this.#buildPoseMarker();
    this.#poseMarker.visible = false;
    this.#scene.add(this.#gridGroup, this.#robotRoot, this.#anchorGroup, this.#trajectoryGroup, this.#poseMarker);

    try {
      this.#controls = new OrbitControls(this.#camera, canvas);
      this.#controls.target.set(0, 0, 0.8);
      this.#controls.enableDamping = true;
      this.#controls.dampingFactor = 0.12;
      this.#controls.minDistance = 0.4;
      this.#controls.maxDistance = 40;
      this.#controls.addEventListener("change", () => this.requestRender());
      this.#controls.addEventListener("start", () => { this.#viewAdjusted = true; });
      this.#controls.update();
    } catch {
      // Controls are an interaction nicety; the scene still renders without them.
      this.#controls = undefined;
    }

    if (this.#onAnchorPick !== undefined) {
      canvas.addEventListener("click", this.#handleClick);
    }
    this.#resizeObserver = new ResizeObserver(() => this.#resize());
    this.#resizeObserver.observe(container);
    this.#loop();
  }

  get modelStatus(): ModelStatus {
    return this.#modelStatus;
  }

  requestRender(): void {
    this.#renderRequested = true;
  }

  setLayers(layers: RobotSceneLayers): void {
    this.#layers = layers;
    this.#applyCoordinateLayers();
    if (this.#points !== undefined) this.#points.visible = layers.pointCloud;
    for (const child of this.#anchorGroup.children) {
      for (const part of child.children) {
        if (part instanceof Sprite) part.visible = layers.anchorLabels;
      }
    }
    this.requestRender();
  }

  /**
   * Load the platform-published model document. Re-entrant: a superseded load
   * is abandoned by token, so a fast robot switch cannot install a stale robot.
   */
  setModel(ref: RobotModelRef | undefined): void {
    if (this.#disposed) return;
    const key = ref === undefined ? undefined : `${ref.url} ${ref.revision ?? ""}`;
    const currentKey = this.#modelUrl === undefined
      ? undefined
      : `${this.#modelUrl} ${this.#modelRevision ?? ""}`;
    if (key === currentKey) return;
    this.#modelLoadToken++;
    const token = this.#modelLoadToken;
    this.#clearRobot();
    this.#modelUrl = ref?.url;
    this.#modelRevision = ref?.revision;
    this.#rootHeightM = ref?.rootHeightM ?? 0;
    this.#localView = ref?.localView === true;
    this.#applyCoordinateLayers();
    if (ref === undefined) {
      this.#modelStatus = "absent";
      this.#modelReason = undefined;
      this.#emitStats();
      this.requestRender();
      return;
    }
    this.#modelStatus = "loading";
    this.#modelReason = undefined;
    this.#meshesLoaded = 0;
    this.#meshesFailed = 0;
    this.#meshesTotal = 0;
    this.#emitStats();

    const loader = new URDFLoader();
    loader.parseVisual = true;
    loader.parseCollision = false;
    loader.loadMeshCb = (path, manager, _material, done) => {
      this.#meshesTotal++;
      const lower = path.toLowerCase();
      const onLoaded = (object: Object3D): void => {
        if (token !== this.#modelLoadToken) {
          disposeTree(object);
          return;
        }
        this.#meshesLoaded++;
        this.#emitStats();
        this.requestRender();
        done(object);
        if (this.#localView && !this.#poseApplied && this.#meshesLoaded === this.#meshesTotal) this.focus();
      };
      const onFailed = (error: unknown): void => {
        if (token !== this.#modelLoadToken) return;
        this.#meshesFailed++;
        this.#emitStats();
        // A missing link mesh must be visibly missing, not replaced by a
        // stand-in solid that would misreport the robot's real geometry.
        done(new Group(), error instanceof Error ? error : new Error(String(error)));
      };
      if (lower.endsWith(".stl")) {
        new STLLoader(manager).load(
          path,
          (geometry) => onLoaded(new Mesh(geometry, this.#linkMaterial())),
          undefined,
          onFailed,
        );
        return;
      }
      if (lower.endsWith(".dae")) {
        new ColladaLoader(manager).load(
          path,
          (result) => {
            if (result === null) onFailed(new Error(`Collada document ${path} produced no scene`));
            else onLoaded(result.scene);
          },
          undefined,
          onFailed,
        );
        return;
      }
      onFailed(new Error(`Unsupported link mesh type for ${path}`));
    };

    loader.load(
      ref.url,
      (robot: URDFRobot) => {
        if (token !== this.#modelLoadToken) {
          disposeTree(robot);
          return;
        }
        if (ref.scale !== undefined) robot.scale.setScalar(ref.scale);
        // A URDF authored Y-up is rotated once into the ROS Z-up scene.
        if (ref.upAxis === "y") robot.rotateX(Math.PI / 2);
        this.#robot = robot;
        this.#robotRoot.add(robot);
        this.#modelStatus = "ready";
        this.#applyJointsToRobot();
        this.#emitStats();
        this.requestRender();
      },
      undefined,
      (error: unknown) => {
        if (token !== this.#modelLoadToken) return;
        this.#modelStatus = "failed";
        this.#modelReason = error instanceof Error ? error.message : "model document failed to load";
        this.#emitStats();
        this.requestRender();
      },
    );
  }

  setJoints(joints: readonly JointTelemetry[]): void {
    this.#lastJoints = joints;
    this.#jointsReported = joints.length;
    this.#applyJointsToRobot();
    this.#emitStats();
    this.requestRender();
  }

  setPose(pose: RobotPose | undefined): void {
    this.#poseFrame = pose?.frame;
    if (pose === undefined) {
      if (this.#localView) { this.#robotRoot.position.set(0, 0, 0); this.#robotRoot.quaternion.identity(); }
      this.#poseApplied = false;
      this.#orientationApplied = false;
      this.#poseMarker.visible = false;
      this.#applyCoordinateLayers();
      this.#emitStats();
      this.requestRender();
      return;
    }
    const firstPose = !this.#poseApplied;
    const z = pose.z ?? 0;
    this.#robotRoot.position.set(pose.x, pose.y, z + this.#rootHeightM);
    const hasQuaternion = pose.qx !== undefined && pose.qy !== undefined
      && pose.qz !== undefined && pose.qw !== undefined;
    if (hasQuaternion) {
      this.#robotRoot.quaternion.set(pose.qx!, pose.qy!, pose.qz!, pose.qw!).normalize();
      this.#orientationApplied = true;
    } else if (pose.yaw !== undefined) {
      this.#robotRoot.quaternion.setFromAxisAngle(new Vector3(0, 0, 1), pose.yaw);
      this.#orientationApplied = true;
    } else {
      this.#robotRoot.quaternion.identity();
      this.#orientationApplied = false;
    }
    this.#poseMarker.position.set(pose.x, pose.y, z);
    this.#poseMarker.quaternion.copy(this.#robotRoot.quaternion);
    this.#poseMarker.visible = true;
    this.#poseApplied = true;
    this.#applyCoordinateLayers();
    if (firstPose && !this.#cloudFocused && !this.#viewAdjusted && this.#worldAligned()) this.focus();
    this.#appendTrajectory(pose.x, pose.y, z);
    this.#emitStats();
    this.requestRender();
  }

  /**
   * Fetch and upload one bulk geometry frame. The declared point count is the
   * contract: a body whose length disagrees is discarded, never partly drawn.
   */
  setPointCloud(source: PointCloudSource | undefined): void {
    if (this.#disposed) return;
    const frameChanged = this.#pointCloudSource?.frame !== source?.frame;
    this.#pointCloudSource = source;
    if (frameChanged) {
      // A delayed world frame must not arrive after entering sensor-only mode.
      this.#pointCloudFrames.offer(undefined);
      this.#cloudBounds = undefined;
      this.#uploadedPointCloudSource = undefined;
      this.#cloudFocused = false;
      this.#setPointCount(0);
    }
    this.#applyCoordinateLayers();
    this.#pointCloudFrames.offer(source);
    if (source === undefined) {
      this.#pointCloudStatus = "absent";
      this.#pointCloudReason = undefined;
      this.#cloudBounds = undefined;
      this.#uploadedPointCloudSource = undefined;
      this.#cloudFocused = false;
      this.#setPointCount(0);
      return;
    }
    if (this.#pointCloudStatus === "absent") this.#pointCloudStatus = "loading";
    this.#emitStats();
  }

  setAnchors(anchors: readonly SpatialAnchorView[]): void {
    const key = anchorKey(anchors);
    if (key === this.#anchorKey) return;
    this.#anchorKey = key;
    this.#anchorMeshes.clear();
    for (const child of [...this.#anchorGroup.children]) {
      this.#anchorGroup.remove(child);
      disposeTree(child);
    }
    for (const anchor of anchors) {
      this.#anchorGroup.add(this.#buildAnchor(anchor));
    }
    this.#anchorCount = anchors.length;
    this.#emitStats();
    this.requestRender();
  }

  /** Frame the camera on the robot, or on the reported pose when it moved. */
  focus(): void {
    if (!this.#worldAligned() && this.#cloudBounds !== undefined) { this.focusPointCloud(); return; }
    if (this.#localView && this.#robot && !this.#poseApplied) {
      const bounds = new Box3().setFromObject(this.#robot);
      if (!bounds.isEmpty()) {
        const center = bounds.getCenter(new Vector3());
        const radius = bounds.getSize(new Vector3()).length() / 2;
        const halfFov = Math.atan(Math.tan(this.#camera.fov * Math.PI / 360) * Math.min(1, this.#camera.aspect));
        this.#camera.position.copy(center).addScaledVector(new Vector3(1.8, 0.5, 1).normalize(), radius * 1.1 / Math.sin(halfFov));
        this.#camera.lookAt(center);
        this.#controls?.target.copy(center);
        this.#controls?.update();
        this.requestRender();
        return;
      }
    }
    const target = this.#poseApplied
      ? this.#robotRoot.position.clone()
      : new Vector3(0, 0, 0.8);
    const offset = new Vector3(2.4, 1.9, 1.4);
    this.#camera.position.copy(target).add(offset);
    this.#controls?.target.copy(target);
    this.#controls?.update();
    this.requestRender();
  }

  /** Frame measured geometry from the sensor-facing side, without transforming it. */
  focusPointCloud(): void {
    const bounds = this.#cloudBounds;
    if (bounds === undefined) return;
    const target = new Vector3(...bounds.center);
    const source = this.#uploadedPointCloudSource;
    const cameraPose = source?.cameraPose;
    let offset = new Vector3(2.4, 1.9, 1.4).normalize();
    if (source?.frame === "camera-optical") offset.set(-1, -0.35, 0.3).normalize();
    else if (cameraPose !== undefined && cameraPose.frame === source?.frame) {
      const q = cameraPose.orientation;
      offset.set(0.3, -0.3, -1).applyQuaternion(new Quaternion(q.x, q.y, q.z, q.w).normalize()).normalize();
    }
    const halfFov = Math.atan(Math.tan(this.#camera.fov * Math.PI / 360) * Math.min(1, this.#camera.aspect));
    const distance = Math.max(0.6, bounds.radius * 1.15 / Math.sin(halfFov));
    this.#camera.position.copy(target).addScaledVector(offset, distance);
    this.#camera.lookAt(target);
    this.#controls?.target.copy(target);
    this.#controls?.update();
    this.#cloudFocused = true;
    this.requestRender();
  }

  clearTrajectory(): void {
    this.#trajectory.length = 0;
    this.#rebuildTrajectory();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#modelLoadToken++;
    this.#pointCloudFrames.dispose();
    if (this.#frameHandle !== undefined) cancelAnimationFrame(this.#frameHandle);
    this.#resizeObserver.disconnect();
    this.#renderer.domElement.removeEventListener("click", this.#handleClick);
    this.#controls?.dispose();
    disposeTree(this.#scene);
    this.#renderer.dispose();
    this.#renderer.domElement.remove();
  }

  // ── internals ─────────────────────────────────────────────────────────

  #measure(): { width: number; height: number } {
    const rect = this.#container.getBoundingClientRect();
    return {
      width: Math.max(1, Math.floor(rect.width) || 320),
      height: Math.max(1, Math.floor(rect.height) || 180),
    };
  }

  #resize(): void {
    if (this.#disposed) return;
    const { width, height } = this.#measure();
    this.#camera.aspect = width / height;
    this.#camera.updateProjectionMatrix();
    this.#renderer.setSize(width, height, false);
    this.requestRender();
  }

  /**
   * Render on demand. `OrbitControls.update()` emits `change` while damping
   * settles, which re-arms the flag, so an interaction keeps drawing without
   * burning a GPU frame on an idle panel.
   */
  #loop = (): void => {
    if (this.#disposed) return;
    this.#frameHandle = requestAnimationFrame(this.#loop);
    this.#controls?.update();
    if (!this.#renderRequested) return;
    this.#renderRequested = false;
    this.#renderer.render(this.#scene, this.#camera);
  };

  #linkMaterial(): MeshStandardMaterial {
    return new MeshStandardMaterial({
      color: 0xc7d3e2,
      metalness: 0.45,
      roughness: 0.55,
    });
  }

  #worldAligned(): boolean {
    return pointCloudSharesPoseFrame(this.#pointCloudSource, this.#poseFrame);
  }

  #applyCoordinateLayers(): void {
    const aligned = this.#worldAligned();
    this.#robotRoot.visible = this.#layers.model && aligned && (this.#poseApplied || (this.#localView && !this.#pointCloudSource));
    this.#anchorGroup.visible = this.#layers.anchors && aligned;
    this.#trajectoryGroup.visible = this.#layers.trajectory && aligned;
    this.#gridGroup.visible = this.#layers.grid && aligned;
    this.#poseMarker.visible = this.#poseApplied && aligned;
    this.requestRender();
  }

  #buildGrid(): void {
    const half = 6;
    const step = 0.5;
    const positions: number[] = [];
    for (let index = -half / step; index <= half / step; index++) {
      const value = index * step;
      positions.push(-half, value, 0, half, value, 0, value, -half, 0, value, half, 0);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    this.#gridGroup.add(new LineSegments(geometry, new LineBasicMaterial({
      color: 0x25303d,
      transparent: true,
      opacity: 0.9,
    })));
    // World origin triad: X red, Y green, Z blue, ROS order and no relabelling.
    const axes = new BufferGeometry();
    axes.setAttribute("position", new BufferAttribute(new Float32Array([
      0, 0, 0.002, 1, 0, 0.002,
      0, 0, 0.002, 0, 1, 0.002,
      0, 0, 0.002, 0, 0, 1,
    ]), 3));
    axes.setAttribute("color", new BufferAttribute(new Float32Array([
      0.96, 0.32, 0.29, 0.96, 0.32, 0.29,
      0.25, 0.73, 0.31, 0.25, 0.73, 0.31,
      0.35, 0.65, 1, 0.35, 0.65, 1,
    ]), 3));
    this.#gridGroup.add(new LineSegments(axes, new LineBasicMaterial({ vertexColors: true })));
  }

  /** Base-frame triad drawn at the reported pose, independent of the model. */
  #buildPoseMarker(): Group {
    const group = new Group();
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array([
      0, 0, 0.01, 0.4, 0, 0.01,
      0, 0, 0.01, 0, 0.3, 0.01,
      0, 0, 0.01, 0, 0, 0.35,
    ]), 3));
    geometry.setAttribute("color", new BufferAttribute(new Float32Array([
      1, 0.42, 0.38, 1, 0.42, 0.38,
      0.35, 0.85, 0.45, 0.35, 0.85, 0.45,
      0.45, 0.72, 1, 0.45, 0.72, 1,
    ]), 3));
    group.add(new LineSegments(geometry, new LineBasicMaterial({ vertexColors: true })));
    return group;
  }

  #clearRobot(): void {
    if (this.#robot !== undefined) {
      this.#robotRoot.remove(this.#robot);
      disposeTree(this.#robot);
      this.#robot = undefined;
    }
    this.#jointsMatched = 0;
  }

  /**
   * Drive the loaded model from reported joint positions only. Unmatched joints
   * stay at their URDF zero and are counted, so the panel can state coverage
   * instead of implying the whole robot is observed.
   */
  #applyJointsToRobot(): void {
    const robot = this.#robot;
    if (robot === undefined) {
      this.#jointsMatched = 0;
      return;
    }
    let matched = 0;
    for (const joint of this.#lastJoints) {
      if (!Number.isFinite(joint.position)) continue;
      // ROS publishes `left_knee`; the URDF names the same joint
      // `left_knee_joint`. Both spellings resolve to one handle.
      const handle = robot.joints[joint.name] ?? robot.joints[`${joint.name}_joint`];
      if (handle === undefined) continue;
      handle.setJointValue(joint.position);
      matched++;
    }
    this.#jointsMatched = matched;
  }

  #appendTrajectory(x: number, y: number, z: number): void {
    const last = this.#trajectory.at(-1);
    if (last !== undefined && last.distanceToSquared(new Vector3(x, y, z)) < 1e-4) return;
    this.#trajectory.push(new Vector3(x, y, z));
    if (this.#trajectory.length > MAX_TRAJECTORY_POINTS) this.#trajectory.shift();
    this.#rebuildTrajectory();
  }

  /** Oldest samples fade out so the newest heading is unambiguous. */
  #rebuildTrajectory(): void {
    for (const child of [...this.#trajectoryGroup.children]) {
      this.#trajectoryGroup.remove(child);
      disposeTree(child);
    }
    const total = this.#trajectory.length;
    if (total < 2) return;
    const segments = total - 1;
    const positions = new Float32Array(segments * 6);
    const colors = new Float32Array(segments * 6);
    for (let index = 0; index < segments; index++) {
      const from = this.#trajectory[index]!;
      const to = this.#trajectory[index + 1]!;
      positions.set([from.x, from.y, from.z, to.x, to.y, to.z], index * 6);
      const ratio = index / segments;
      const rgb = [0.16 + ratio * 0.2, 0.5 + ratio * 0.35, 0.6 + ratio * 0.35];
      colors.set([...rgb, ...rgb], index * 6);
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(positions, 3));
    geometry.setAttribute("color", new BufferAttribute(colors, 3));
    this.#trajectoryGroup.add(new LineSegments(
      geometry,
      new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9 }),
    ));
  }

  #uploadPointCloud(buffer: ArrayBuffer, source: PointCloudSource): void {
    const decoded = decodePointCloud(buffer, source);
    const { count, colors } = decoded;
    const positions = pointCloudScenePositions(decoded.positions, source.frame);
    const points = this.#ensurePoints(count);
    const geometry = points.geometry;
    const positionAttribute = geometry.getAttribute("position") as BufferAttribute;
    (positionAttribute.array as Float32Array).set(positions);
    positionAttribute.needsUpdate = true;
    const colorAttribute = geometry.getAttribute("color") as BufferAttribute;
    const colorArray = colorAttribute.array as Float32Array;
    if (colors === undefined) {
      // Height ramp keeps an uncoloured cloud readable without inventing RGB.
      for (let index = 0; index < count; index++) {
        const height = Math.max(0, Math.min(1, (positions[index * 3 + 2]! + 0.2) / 2.2));
        colorArray[index * 3] = 0.25 + height * 0.35;
        colorArray[index * 3 + 1] = 0.55 + height * 0.35;
        colorArray[index * 3 + 2] = 0.85 - height * 0.25;
      }
    } else {
      for (let index = 0; index < count * 3; index++) colorArray[index] = colors[index]! / 255;
    }
    colorAttribute.needsUpdate = true;
    geometry.setDrawRange(0, count);
    geometry.computeBoundingSphere();
    this.#uploadedPointCloudSource = source;
    this.#cloudBounds = pointCloudBounds(positions);
    if (!this.#cloudFocused && !this.#viewAdjusted) this.focusPointCloud();
    this.#setPointCount(count);
  }

  #ensurePoints(count: number): Points {
    const existing = this.#points;
    const capacity = existing === undefined
      ? 0
      : (existing.geometry.getAttribute("position") as BufferAttribute).count;
    if (existing !== undefined && capacity >= count) return existing;
    if (existing !== undefined) {
      this.#scene.remove(existing);
      disposeTree(existing);
    }
    const geometry = new BufferGeometry();
    const position = new BufferAttribute(new Float32Array(count * 3), 3);
    position.setUsage(DynamicDrawUsage);
    const color = new BufferAttribute(new Float32Array(count * 3), 3);
    color.setUsage(DynamicDrawUsage);
    geometry.setAttribute("position", position);
    geometry.setAttribute("color", color);
    geometry.setDrawRange(0, 0);
    const points = new Points(geometry, new PointsMaterial({
      size: this.#variant === "full" ? 0.02 : 0.03,
      vertexColors: true,
      sizeAttenuation: true,
    }));
    points.frustumCulled = false;
    points.visible = this.#layers.pointCloud;
    this.#points = points;
    this.#scene.add(points);
    return points;
  }

  #setPointCount(count: number): void {
    this.#pointCount = count;
    if (count === 0 && this.#points !== undefined) this.#points.geometry.setDrawRange(0, 0);
    this.#emitStats();
    this.requestRender();
  }

  #buildAnchor(anchor: SpatialAnchorView): Group {
    const group = new Group();
    const [dx, dy, dz] = anchorSize(anchor.category);
    const color = anchorColor(anchor.label);
    const active = anchor.status === undefined || anchor.status === "active";
    const opacity = active ? 1 : 0.35;
    const box = new BufferGeometry();
    box.setAttribute("position", new BufferAttribute(boxCorners(dx, dy, dz), 3));
    box.setIndex(BOX_TRIANGLES);
    const fill = new Mesh(box, new MeshBasicMaterial({
      color,
      transparent: true,
      opacity: opacity * 0.1,
      depthWrite: false,
    }));
    fill.position.set(anchor.x, anchor.y, anchor.z);
    group.add(fill);
    this.#anchorMeshes.set(fill, anchor);
    const edges = new LineSegments(new EdgesGeometry(box), new LineBasicMaterial({
      color,
      transparent: true,
      opacity: opacity * 0.95,
    }));
    edges.position.copy(fill.position);
    group.add(edges);
    const label = this.#buildLabel(anchor.label, color, opacity);
    if (label !== undefined) {
      label.position.set(anchor.x, anchor.y, anchor.z + dz / 2 + 0.09);
      label.visible = this.#layers.anchorLabels;
      group.add(label);
    }
    const bottom = anchor.z - dz / 2;
    if (bottom > 0.02) {
      const drop = new BufferGeometry().setFromPoints([
        new Vector3(anchor.x, anchor.y, 0),
        new Vector3(anchor.x, anchor.y, bottom),
      ]);
      group.add(new LineSegments(drop, new LineBasicMaterial({
        color,
        transparent: true,
        opacity: opacity * 0.35,
      })));
    }
    return group;
  }

  #buildLabel(text: string, color: Color, opacity: number): Sprite | undefined {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    if (context === null) return undefined;
    context.font = "bold 30px ui-monospace, SFMono-Regular, Menlo, monospace";
    const textWidth = Math.min(context.measureText(text).width, 470);
    const pillWidth = textWidth + 28;
    const pillX = (512 - pillWidth) / 2;
    context.fillStyle = `#${color.getHexString()}`;
    context.globalAlpha = 0.88;
    context.beginPath();
    context.roundRect(pillX, 8, pillWidth, 48, 24);
    context.fill();
    context.globalAlpha = 1;
    context.fillStyle = "#0b1017";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(text, 256, 32, 470);
    const texture = new CanvasTexture(canvas);
    const sprite = new Sprite(new SpriteMaterial({
      map: texture,
      transparent: true,
      opacity,
      depthTest: false,
    }));
    sprite.scale.set(0.62, 0.078, 1);
    return sprite;
  }

  readonly #handleClick = (event: MouseEvent): void => {
    const pick = this.#onAnchorPick;
    if (pick === undefined || this.#anchorMeshes.size === 0 || !this.#anchorGroup.visible) return;
    const rect = this.#renderer.domElement.getBoundingClientRect();
    const pointer = new Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new Raycaster();
    raycaster.setFromCamera(pointer, this.#camera);
    const hits = raycaster.intersectObjects([...this.#anchorMeshes.keys()], false);
    const first = hits[0]?.object;
    const anchor = first === undefined ? undefined : this.#anchorMeshes.get(first as Mesh);
    if (anchor !== undefined) pick(anchor);
  };

  #emitStats(): void {
    this.#onStats?.(Object.freeze({
      modelStatus: this.#modelStatus,
      ...(this.#modelReason === undefined ? {} : { modelReason: this.#modelReason }),
      meshesLoaded: this.#meshesLoaded,
      meshesFailed: this.#meshesFailed,
      meshesTotal: this.#meshesTotal,
      jointsMatched: this.#jointsMatched,
      jointsReported: this.#jointsReported,
      modelJoints: Object.keys(this.#robot?.joints ?? {}).length,
      points: this.#pointCount,
      ...(this.#pointCloudSource?.frame === undefined ? {} : { pointCloudFrame: this.#pointCloudSource.frame }),
      coordinateMode: this.#worldAligned() ? "world" : "cloud-local",
      pointCloudStatus: this.#pointCloudStatus,
      ...(this.#pointCloudReason === undefined ? {} : { pointCloudReason: this.#pointCloudReason }),
      anchors: this.#anchorCount,
      poseApplied: this.#poseApplied,
      orientationApplied: this.#orientationApplied,
    }));
  }
}

const BOX_TRIANGLES = Object.freeze([
  0, 1, 2, 2, 3, 0,
  4, 5, 6, 6, 7, 4,
  0, 4, 7, 7, 1, 0,
  3, 2, 6, 6, 5, 3,
  0, 3, 5, 5, 4, 0,
  1, 7, 6, 6, 2, 1,
]) as unknown as number[];

function boxCorners(dx: number, dy: number, dz: number): Float32Array {
  const x = dx / 2;
  const y = dy / 2;
  const z = dz / 2;
  return new Float32Array([
    -x, -y, z, x, -y, z, x, y, z, -x, y, z,
    -x, -y, -z, x, -y, -z, x, y, -z, -x, y, -z,
  ]);
}
