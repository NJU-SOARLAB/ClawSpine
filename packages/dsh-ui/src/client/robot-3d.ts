import type { CSSProperties, ReactNode } from "react";
import {
  createElement as h,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  RobotViewSnapshot,
  SpatialAnchorView,
} from "../types.js";
import {
  DEFAULT_SCENE_LAYERS,
  RobotScene,
  type RobotSceneLayers,
  type RobotSceneStats,
} from "./robot-scene.js";

/**
 * React seam for the live 3D Robot View. Every transform shown here comes from
 * published telemetry: with no model document, no pose, or no joints the panel
 * says so in place of drawing a plausible robot.
 */

const surface = "#0b1017";
const surfaceRaised = "#121a24";
const border = "#232f3d";
const textPrimary = "#eef3f9";
const textMuted = "#93a1b3";
const accentLive = "#55d98b";
const accentWarn = "#f0b84b";
const accentError = "#f4707a";
const accentInfo = "#5bbcff";

const monoStyle: CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontVariantNumeric: "tabular-nums",
};

export interface Robot3DViewProps {
  readonly robot: RobotViewSnapshot;
  readonly onExpand?: () => void;
  /**
   * Release this tile's WebGL context while the fullscreen view owns the scene,
   * so the Dashboard never holds two live contexts for the same robot.
   */
  readonly suspended?: boolean;
}

export interface Robot3DOverlayProps {
  readonly robot: RobotViewSnapshot;
  readonly onClose: () => void;
}

interface SceneHandle {
  readonly containerRef: (node: HTMLDivElement | null) => void;
  readonly stats: RobotSceneStats | undefined;
  readonly focus: () => void;
  readonly focusPointCloud: () => void;
  readonly clearTrajectory: () => void;
  readonly unavailableReason: string | undefined;
}

function useRobotScene(
  robot: RobotViewSnapshot,
  variant: "tile" | "full",
  layers: RobotSceneLayers,
  onAnchorPick?: (anchor: SpatialAnchorView) => void,
): SceneHandle {
  const sceneRef = useRef<RobotScene | undefined>(undefined);
  const nodeRef = useRef<HTMLDivElement | undefined>(undefined);
  const pickRef = useRef<((anchor: SpatialAnchorView) => void) | undefined>(onAnchorPick);
  const [stats, setStats] = useState<RobotSceneStats | undefined>(undefined);
  const [unavailableReason, setUnavailableReason] = useState<string | undefined>(undefined);
  const latestRobot = useRef(robot);
  const latestLayers = useRef(layers);
  latestRobot.current = robot;
  latestLayers.current = layers;
  pickRef.current = onAnchorPick;

  // A callback ref keeps scene construction tied to the real mounted element
  // instead of racing a layout effect against the Details column resize.
  const containerRef = useCallback((node: HTMLDivElement | null) => {
    if (node === nodeRef.current) return;
    sceneRef.current?.dispose();
    sceneRef.current = undefined;
    nodeRef.current = node ?? undefined;
    if (node === null) return;
    try {
      setUnavailableReason(undefined);
      sceneRef.current = new RobotScene(node, {
        variant,
        onStats: setStats,
        onAnchorPick: (anchor) => pickRef.current?.(anchor),
      });
      // Returning from fullscreen remounts this canvas without changing telemetry
      // dependencies. Replay the current sample into the fresh scene as well.
      const current = latestRobot.current;
      sceneRef.current.setModel(current.model);
      sceneRef.current.setJoints(current.joints);
      sceneRef.current.setPose(current.pose);
      sceneRef.current.setPointCloud(current.pointCloud);
      sceneRef.current.setAnchors(current.spatialAnchors);
      sceneRef.current.setLayers(latestLayers.current);
    } catch (error) {
      // No WebGL context available: leave the panel in its unavailable state
      // rather than crashing the whole Dashboard view.
      sceneRef.current?.dispose();
      sceneRef.current = undefined;
      setStats(undefined);
      setUnavailableReason(error instanceof Error ? error.message : String(error));
    }
  }, [variant]);

  useEffect(() => () => {
    sceneRef.current?.dispose();
    sceneRef.current = undefined;
  }, []);

  const modelUrl = robot.model?.url;
  const modelRevision = robot.model?.revision;
  useEffect(() => {
    sceneRef.current?.setModel(robot.model);
    // The model document is immutable per (url, revision); reloading on every
    // 10 Hz snapshot would refetch tens of megabytes of meshes.
  }, [modelUrl, modelRevision]);
  useEffect(() => {
    sceneRef.current?.setJoints(robot.joints);
  }, [robot.joints]);
  useEffect(() => {
    sceneRef.current?.setPose(robot.pose);
  }, [robot.pose]);
  const pointCloudUrl = robot.pointCloud?.url;
  const pointCloudFrame = robot.pointCloud?.frame;
  useEffect(() => {
    sceneRef.current?.setPointCloud(robot.pointCloud);
  }, [pointCloudUrl, pointCloudFrame]);
  useEffect(() => {
    sceneRef.current?.setAnchors(robot.spatialAnchors);
  }, [robot.spatialAnchors]);
  useEffect(() => {
    sceneRef.current?.setLayers(layers);
  }, [layers]);

  return {
    containerRef,
    stats,
    focus: () => sceneRef.current?.focus(),
    focusPointCloud: () => sceneRef.current?.focusPointCloud(),
    clearTrajectory: () => sceneRef.current?.clearTrajectory(),
    unavailableReason,
  };
}

function chip(label: string, color: string, key?: string): ReactNode {
  return h("span", {
    key: key ?? label,
    style: {
      display: "inline-flex",
      alignItems: "center",
      border: `1px solid ${color}`,
      borderRadius: 999,
      padding: "2px 7px",
      color,
      background: `${color}1f`,
      ...monoStyle,
      fontSize: 10,
      lineHeight: 1.5,
      whiteSpace: "nowrap",
    },
  }, label);
}

function modelChip(stats: RobotSceneStats | undefined, hasModel: boolean): ReactNode {
  if (!hasModel) return chip("NO MODEL", accentWarn);
  switch (stats?.modelStatus) {
    case "ready":
      return chip(
        stats.meshesFailed === 0 ? "MODEL" : `MODEL ${stats.meshesFailed} MISSING`,
        stats.meshesFailed === 0 ? accentLive : accentWarn,
      );
    case "failed":
      return chip("MODEL FAILED", accentError);
    case "loading":
      return chip(
        stats.meshesTotal === 0 ? "LOADING" : `LOADING ${stats.meshesLoaded}/${stats.meshesTotal}`,
        accentInfo,
      );
    default:
      return chip("NO GL", accentWarn);
  }
}

/**
 * One-line provenance summary. It never says a value is measured when the
 * producer did not report it, which is why it is a pure exported function.
 */
export function describeRobotViewProvenance(
  robot: RobotViewSnapshot,
  stats: RobotSceneStats | undefined,
): string {
  const parts: string[] = [];
  if (!robot.availability.joints || robot.joints.length === 0) parts.push("no joint telemetry");
  else if (stats === undefined) parts.push(`${robot.joints.length} joints reported`);
  else parts.push(`${stats.jointsMatched}/${stats.jointsReported} joints driven`);
  if (stats?.orientationApplied === true) parts.push("base pose from telemetry");
  else if (stats?.poseApplied === true) parts.push("position only, orientation unreported");
  else parts.push("pose unreported");
  if (robot.pointCloud !== undefined && stats !== undefined && stats.points > 0) {
    parts.push(`${stats.points.toLocaleString()} points`);
    if (stats.coordinateMode === "cloud-local" || robot.pointCloud.frame === "camera-optical") parts.push("sensor/local origin · world overlays hidden");
    else if (robot.pointCloud.frame !== undefined) parts.push(robot.pointCloud.frame);
  }
  if (stats?.pointCloudStatus === "failed") parts.push(`cloud update failed: ${stats.pointCloudReason ?? "unknown error"}`);
  else if (robot.pointCloudUnavailableReason) parts.push(robot.pointCloudUnavailableReason);
  if (robot.spatialAnchors.length > 0) parts.push(`${robot.spatialAnchors.length} anchors`);
  return parts.join(" · ");
}

function expandGlyph(): ReactNode {
  return h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
    h("path", {
      d: "M9.5 2h4.5v4.5M6.5 14H2V9.5M14 2l-5 5M2 14l5-5",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
    }));
}

const iconButtonStyle: CSSProperties = {
  display: "grid",
  width: 24,
  height: 24,
  padding: 0,
  placeItems: "center",
  border: `1px solid ${border}`,
  borderRadius: 7,
  color: textMuted,
  background: surfaceRaised,
  cursor: "pointer",
};

/** Compact Dashboard tile: the 3D counterpart of the RGB and depth tiles. */
export function Robot3DTile({ robot, onExpand, suspended }: Robot3DViewProps): ReactNode {
  const scene = useRobotScene(robot, "tile", DEFAULT_SCENE_LAYERS);
  return h("figure", {
    style: {
      minWidth: 0,
      margin: 0,
      overflow: "hidden",
      border: `1px solid #2c3440`,
      borderRadius: 11,
      background: surface,
      boxShadow: "0 6px 20px rgba(18, 24, 33, .12)",
    },
  },
  h("figcaption", {
    style: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 6,
      minHeight: 35,
      padding: "0 9px",
      color: textPrimary,
      fontSize: 11,
      fontWeight: 650,
    },
  },
  h("span", null, "Robot · 3D"),
  h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6 } },
    suspended === true ? chip("FULLSCREEN", accentInfo) : modelChip(scene.stats, robot.model !== undefined),
    robot.pointCloud === undefined || suspended === true ? null : h("button", {
      type: "button", "aria-label": "Frame the measured point cloud", title: "Frame point cloud",
      style: { ...iconButtonStyle, width: "auto", padding: "0 6px", fontSize: 10 }, onClick: scene.focusPointCloud,
    }, "Fit cloud"),
    onExpand === undefined ? null : h("button", {
      type: "button",
      "aria-label": "Open the fullscreen 3D robot state view",
      title: "Fullscreen 3D robot state",
      "data-clawspine-robot3d-expand": "true",
      style: iconButtonStyle,
      onClick: onExpand,
    }, expandGlyph()))),
  suspended === true
    ? h("div", {
      style: {
        display: "grid",
        width: "100%",
        height: 150,
        placeItems: "center",
        color: textMuted,
        background: surface,
        fontSize: 10,
        textAlign: "center",
      },
    }, "Scene is rendering in the fullscreen view")
    : robot.model === undefined && robot.pointCloud === undefined && robot.spatialAnchors.length === 0
      ? h("div", {
        "data-unavailable": "3D robot model",
        role: "status",
        style: { display: "grid", placeItems: "center", width: "100%", height: 150, color: textMuted, fontSize: 11 },
      }, "3D robot model unavailable")
    : h("div", {
      ref: scene.containerRef,
      "data-clawspine-robot3d": "tile",
      style: { position: "relative", width: "100%", height: 150, background: surface },
    }),
  h("div", {
    style: {
      padding: "5px 8px 6px",
      color: textMuted,
      background: surface,
      fontSize: 9,
      ...monoStyle,
    },
  }, describeRobotViewProvenance(robot, scene.stats)),
  scene.unavailableReason ? h("div", { role: "status", style: { color: accentWarn, fontSize: 10, padding: "4px 8px" } },
    `3D renderer unavailable: ${scene.unavailableReason}`) : null,
  );
}

const LAYER_LABELS: ReadonlyArray<readonly [keyof RobotSceneLayers, string]> = Object.freeze([
  ["model", "Model"],
  ["pointCloud", "Point cloud"],
  ["anchors", "Semantics"],
  ["anchorLabels", "Labels"],
  ["trajectory", "Trajectory"],
  ["grid", "z=0 grid"],
]);

function toggle(label: string, active: boolean, onClick: () => void): ReactNode {
  return h("button", {
    key: label,
    type: "button",
    "aria-pressed": active,
    style: {
      height: 24,
      padding: "0 9px",
      border: `1px solid ${active ? accentInfo : border}`,
      borderRadius: 999,
      color: active ? accentInfo : textMuted,
      background: active ? `${accentInfo}1f` : surfaceRaised,
      font: "inherit",
      fontSize: 10,
      cursor: "pointer",
      whiteSpace: "nowrap",
    },
    onClick,
  }, label);
}

function metric(label: string, value: string): ReactNode {
  return h(Fragment, { key: label },
    h("span", { style: { color: textMuted, fontSize: 10 } }, label),
    h("code", { style: { color: textPrimary, fontSize: 11, ...monoStyle } }, value));
}

function hudPanel(title: string, body: ReactNode, key: string): ReactNode {
  return h("section", {
    key,
    style: {
      border: `1px solid ${border}`,
      borderRadius: 10,
      background: "rgba(11, 16, 23, .82)",
      backdropFilter: "blur(6px)",
    },
  },
  h("header", {
    style: {
      padding: "7px 10px",
      borderBottom: `1px solid ${border}`,
      color: textPrimary,
      fontSize: 11,
      fontWeight: 650,
      letterSpacing: ".03em",
    },
  }, title),
  h("div", { style: { padding: "8px 10px" } }, body));
}

function poseHud(robot: RobotViewSnapshot, stats: RobotSceneStats | undefined): ReactNode {
  if (robot.pose === undefined) {
    return h("div", {
      "data-unavailable": "Pose",
      style: { color: textMuted, fontStyle: "italic", fontSize: 11 },
    }, "Pose unavailable");
  }
  const pose = robot.pose;
  return h("div", {
    style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "5px 12px", alignItems: "baseline" },
  },
  metric("frame", pose.frame ?? "unspecified"),
  metric("x", `${pose.x.toFixed(3)} m`),
  metric("y", `${pose.y.toFixed(3)} m`),
  metric("z", pose.z === undefined ? "unreported" : `${pose.z.toFixed(3)} m`),
  metric("yaw", pose.yaw === undefined ? "unreported" : `${(pose.yaw * 180 / Math.PI).toFixed(1)}°`),
  metric("orientation", stats?.orientationApplied === true ? "applied" : "unreported"),
  );
}

function geometryHud(robot: RobotViewSnapshot, stats: RobotSceneStats | undefined): ReactNode {
  const cloud = robot.pointCloud;
  return h("div", {
    style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "5px 12px", alignItems: "baseline" },
  },
  metric("model joints", stats === undefined ? "—" : String(stats.modelJoints)),
  metric("joints driven", stats === undefined ? "—" : `${stats.jointsMatched}/${stats.jointsReported}`),
  metric("meshes", stats === undefined
    ? "—"
    : `${stats.meshesLoaded}/${stats.meshesTotal}${stats.meshesFailed > 0 ? ` (${stats.meshesFailed} failed)` : ""}`),
  metric("points", cloud === undefined
    ? robot.pointCloudUnavailableReason ?? "unavailable"
    : `${(stats?.points ?? 0).toLocaleString()} of ${cloud.pointCount.toLocaleString()}`),
  metric("cloud frame", cloud?.frame ?? "unreported"),
  metric("overlays", stats?.coordinateMode === "cloud-local" ? "local cloud only · world overlays hidden" : "shared pose frame"),
  metric("reference grid", "z=0 coordinate plane · not detected floor"),
  ...(cloud?.intrinsics === undefined ? [] : [metric("depth calibration", `${cloud.intrinsics.width}×${cloud.intrinsics.height} · fx ${cloud.intrinsics.fx.toFixed(1)} · fy ${cloud.intrinsics.fy.toFixed(1)}`)]),
  metric("cloud status", stats?.pointCloudReason ?? stats?.pointCloudStatus ?? "unreported"),
  metric("cloud colour", cloud === undefined ? "—" : cloud.hasColor ? "sensor RGB" : "height ramp"),
  );
}

function anchorList(
  robot: RobotViewSnapshot,
  selected: SpatialAnchorView | undefined,
  onSelect: (anchor: SpatialAnchorView) => void,
): ReactNode {
  if (!robot.availability.spatialAnchors) {
    return h("div", {
      "data-unavailable": "Spatial anchors",
      style: { color: textMuted, fontStyle: "italic", fontSize: 11 },
    }, "Spatial memory provider unavailable");
  }
  if (robot.spatialAnchors.length === 0) {
    return h("div", { style: { color: textMuted, fontSize: 11 } }, "No semantic anchors published");
  }
  return h("div", { style: { display: "grid", gap: 4, maxHeight: 240, overflow: "auto" } },
    robot.spatialAnchors.map((anchor) => h("button", {
      key: anchor.id,
      type: "button",
      onClick: () => onSelect(anchor),
      style: {
        display: "grid",
        gap: 2,
        padding: "5px 7px",
        border: `1px solid ${anchor.id === selected?.id ? accentInfo : border}`,
        borderRadius: 7,
        color: textPrimary,
        background: anchor.id === selected?.id ? `${accentInfo}1a` : "transparent",
        font: "inherit",
        textAlign: "left",
        cursor: "pointer",
      },
    },
    h("span", { style: { display: "flex", justifyContent: "space-between", gap: 8, fontSize: 11 } },
      h("strong", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, anchor.label),
      h("span", { style: { color: textMuted, ...monoStyle, fontSize: 9 } },
        anchor.status ?? (anchor.category ?? ""))),
    h("code", { style: { color: textMuted, fontSize: 9, ...monoStyle } },
      `${anchor.x.toFixed(2)}, ${anchor.y.toFixed(2)}, ${anchor.z.toFixed(2)}${anchor.frame === undefined ? "" : ` · ${anchor.frame}`}`),
    selected?.id !== anchor.id || anchor.summary === undefined ? null : h("span", {
      style: { color: textMuted, fontSize: 10, whiteSpace: "pre-wrap" },
    }, anchor.summary))));
}

/**
 * Fullscreen robot state view. It requests real browser fullscreen and also
 * covers the viewport on its own, so an ancestor that blocks the Fullscreen API
 * still gets the full-window layout.
 */
export function Robot3DOverlay({ robot, onClose }: Robot3DOverlayProps): ReactNode {
  const [layers, setLayers] = useState<RobotSceneLayers>(DEFAULT_SCENE_LAYERS);
  const [selected, setSelected] = useState<SpatialAnchorView | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scene = useRobotScene(robot, "full", layers, setSelected);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    const root = rootRef.current;
    // Fullscreen is best-effort: some embedders deny it without a gesture.
    void root?.requestFullscreen?.({ navigationUI: "hide" }).catch(() => undefined);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (document.fullscreenElement !== null) void document.exitFullscreen().catch(() => undefined);
    };
  }, [onClose]);

  const anchorSelected = selected === undefined
    ? undefined
    : robot.spatialAnchors.find((candidate) => candidate.id === selected.id) ?? selected;

  return h("div", {
    ref: rootRef,
    "data-clawspine-robot3d": "fullscreen",
    role: "dialog",
    "aria-label": `${robot.robotId} 3D robot state`,
    style: {
      position: "fixed",
      inset: 0,
      zIndex: 2147483000,
      display: "grid",
      gridTemplateRows: "auto minmax(0, 1fr)",
      color: textPrimary,
      background: surface,
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
    },
  },
  h("header", {
    style: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: 8,
      padding: "9px 12px",
      borderBottom: `1px solid ${border}`,
      background: surfaceRaised,
    },
  },
  h("strong", { style: { fontSize: 13 } }, `${robot.robotId} · 3D robot state`),
  robot.safety === undefined
    ? null
    : chip(robot.safety.state, robot.safety.state === "ACTIVE" ? accentLive : accentError),
  chip(robot.synchronized ? "LIVE" : "RESYNC", robot.synchronized ? accentLive : accentWarn),
  modelChip(scene.stats, robot.model !== undefined),
  h("span", { style: { flex: 1 } }),
  h("span", { style: { display: "flex", flexWrap: "wrap", gap: 5 } },
    LAYER_LABELS.map(([key, label]) => toggle(
      label,
      layers[key],
      () => setLayers((current) => ({ ...current, [key]: !current[key] })),
    ))),
  h("button", {
    type: "button",
    style: { ...iconButtonStyle, width: "auto", padding: "0 10px" },
    onClick: scene.focus,
    title: "Re-frame the camera on the reported base pose",
  }, "Recenter"),
  robot.pointCloud === undefined ? null : h("button", {
    type: "button", style: { ...iconButtonStyle, width: "auto", padding: "0 10px" },
    onClick: scene.focusPointCloud, title: "Frame the measured point cloud",
  }, "Fit cloud"),
  h("button", {
    type: "button",
    style: { ...iconButtonStyle, width: "auto", padding: "0 10px" },
    onClick: scene.clearTrajectory,
    title: "Clear the accumulated odometry trail",
  }, "Clear trail"),
  h("button", {
    type: "button",
    "aria-label": "Close the fullscreen 3D robot state view",
    title: "Close (Esc)",
    style: { ...iconButtonStyle, fontSize: 16 },
    onClick: onClose,
  }, "×")),
  h("div", { style: { position: "relative", minHeight: 0 } },
    h("div", {
      ref: scene.containerRef,
      style: { position: "absolute", inset: 0 },
    }),
    h("div", {
      style: {
        position: "absolute",
        top: 12,
        left: 12,
        display: "grid",
        gap: 9,
        width: "min(320px, 34vw)",
        maxHeight: "calc(100% - 24px)",
        overflow: "auto",
        pointerEvents: "auto",
      },
    },
    hudPanel("Pose · world", poseHud(robot, scene.stats), "pose"),
    hudPanel("Geometry", geometryHud(robot, scene.stats), "geometry"),
    hudPanel(
      `Semantic anchors${robot.spatialAnchors.length === 0 ? "" : ` · ${robot.spatialAnchors.length}`}`,
      anchorList(robot, anchorSelected, setSelected),
      "anchors",
    )),
    scene.stats?.modelStatus === "failed" || (robot.model === undefined && scene.stats !== undefined)
      ? h("div", {
        role: "status",
        style: {
          position: "absolute",
          right: 12,
          bottom: 12,
          maxWidth: "min(420px, 46vw)",
          padding: "9px 11px",
          border: `1px solid ${accentWarn}`,
          borderRadius: 9,
          color: accentWarn,
          background: "rgba(11, 16, 23, .9)",
          fontSize: 11,
        },
      }, robot.model === undefined
        ? "No robot model document is published. Configure the platform model asset root to render link geometry; pose, point cloud and semantics above are live."
        : `Robot model failed to load: ${scene.stats?.modelReason ?? "unknown error"}`)
      : null),
  );
}
