import type { ChangeEvent, CSSProperties, ReactNode } from "react";
import {
  createElement as h,
  Fragment,
  useEffect,
  useReducer,
  useState,
} from "react";
import type {
  ClawSpineClientContext,
} from "@clawspine/dsh-runtime/compat/ui-client";
import type { JsonValue } from "@clawspine/core";
import type {
  AgentLifecycleView,
  InvocationView,
  RobotMediaKind,
  RobotMediaSource,
  RobotViewSnapshot,
  RosTopicHealth,
} from "../types.js";
import {
  INITIAL_ROBOT_VIEW_STATE,
  robotViewReducer,
  selectedRobot,
} from "./reducer.js";
import { RobotViewRpcClient } from "./rpc.js";
import { Robot3DOverlay, Robot3DTile } from "./robot-3d.js";
import { robotDisplayName, robotIcon } from "./robot-icon.js";
import { useCameraPresentation } from "./camera-presentation.js";
import { parseNativeSessionFragment } from "./native-session-view.js";
import { useRobotSettings } from "./plugin-settings.js";
import { NativeRobotControls } from "./native-controls.js";

const colors = {
  canvas: "var(--dsw-alias-bg-base, #ffffff)",
  panel: "var(--dsw-alias-bg-base, #ffffff)",
  raised: "var(--dsw-alias-bg-layer-1, #f6f8fb)",
  border: "var(--dsw-alias-border-l2, #dfe3ea)",
  text: "var(--dsw-alias-label-primary, #171a21)",
  muted: "var(--dsw-alias-label-tertiary, #707887)",
  secondary: "var(--dsw-alias-label-secondary, #4b5362)",
  accent: "var(--dsw-alias-state-business-primary, #246bfd)",
  safe: "var(--dsw-alias-state-success-primary, #16a05d)",
  warning: "var(--dsw-alias-state-warn-primary, #b7791f)",
  danger: "var(--dsw-alias-state-error-primary, #d92d20)",
  purple: "#7c5ce7",
  image: "#171c24",
};

const pageStyle: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  height: "100%",
  minHeight: "100%",
  overflow: "auto",
  padding: "14px clamp(12px, 2vw, 20px) 28px",
  color: colors.text,
  background: colors.canvas,
  fontFamily: "ui-sans-serif, system-ui, sans-serif",
  fontSize: 13,
  overflowWrap: "anywhere",
};

const responsiveStyles = `
[data-clawspine-media-grid="arena"] [data-clawspine-camera-image] {
  width: 100% !important; height: auto !important; aspect-ratio: 4 / 3; object-fit: contain;
}
@container clawspine-dashboard (max-width: 620px) {
  [data-clawspine-media-grid] { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
  [data-clawspine-robot-tile] { grid-column: 1 / -1; }
  [data-clawspine-progress-grid] { grid-template-columns: minmax(0, 1fr) !important; }
  [data-clawspine-camera-image] { height: 118px !important; }
  [data-clawspine-media-grid="arena"] [data-clawspine-camera-image] { height: auto !important; aspect-ratio: 4 / 3; }
}
@container clawspine-dashboard (max-width: 300px) {
  [data-clawspine-media-grid] { grid-template-columns: minmax(0, 1fr) !important; }
}
`;

const topGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
  gap: 9,
  alignItems: "stretch",
};

const operationsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
  gap: 9,
  marginTop: 9,
};

const panelStyle: CSSProperties = {
  boxSizing: "border-box",
  minWidth: 0,
  overflow: "hidden",
  border: `1px solid ${colors.border}`,
  borderRadius: 12,
  background: colors.panel,
  boxShadow: "var(--dsw-shadow-lv1, 0 1px 2px rgba(17, 24, 39, .04))",
};

const panelHeaderStyle: CSSProperties = {
  boxSizing: "border-box",
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  minHeight: 36,
  padding: "7px 11px",
  borderBottom: `1px solid ${colors.border}`,
};

const scrollBodyStyle: CSSProperties = {
  maxHeight: 230,
  overflow: "auto",
  padding: 10,
};

const monoStyle: CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontVariantNumeric: "tabular-nums",
};

export interface RobotDashboardViewProps {
  /** Supplied by the session-scoped native `conversation.view` slot. */
  readonly sessionId: string;
  /** Native tab visibility; hidden tabs release polling and the WebGL scene. */
  readonly visible?: boolean;
  /** A robot Session's Dashboard follows its actual Host-owned robot. */
  readonly robotId?: string;
  readonly onClose?: () => void;
}

export interface RobotDashboardViewOptions {
  readonly mode?: "tab" | "split";
  readonly onClose?: () => void;
}

export interface BlackboardEntry {
  readonly key: string;
  readonly value: JsonValue;
}

/** Stable, bounded presentation projection; React supplies all escaping. */
export function flattenBlackboard(value: JsonValue, limit = 128): readonly BlackboardEntry[] {
  const output: BlackboardEntry[] = [];
  const visit = (current: JsonValue, path: string): void => {
    if (output.length >= limit) return;
    if (current !== null && typeof current === "object" && !Array.isArray(current)) {
      for (const [key, child] of Object.entries(current)) {
        visit(child, path === "" ? key : `${path}.${key}`);
        if (output.length >= limit) break;
      }
      return;
    }
    output.push(Object.freeze({ key: path || "value", value: current }));
  };
  visit(value, "");
  return Object.freeze(output);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function timestamp(value: number | undefined): string {
  return value === undefined ? "—" : new Date(value).toLocaleTimeString();
}

function duration(start: number | undefined, end: number | undefined): string {
  if (start === undefined) return "—";
  const value = Math.max(0, (end ?? Date.now()) - start);
  return value < 1_000 ? `${value} ms` : `${(value / 1_000).toFixed(1)} s`;
}

function formatValue(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toFixed(4);
  if (typeof value === "boolean" || value === null) return String(value);
  const encoded = JSON.stringify(value);
  return encoded.length > 160 ? `${encoded.slice(0, 157)}…` : encoded;
}

function statusColor(value: string): string {
  const normalized = value.toLowerCase();
  if (["healthy", "active", "idle", "succeeded", "completed", "allow"].includes(normalized)) return colors.safe;
  if (["stale", "recovering", "running", "processing", "queued"].includes(normalized)) return colors.warning;
  if (["missing", "error", "failed", "blocked", "emergency", "fail_stop", "estop_latched"].includes(normalized)) return colors.danger;
  return colors.muted;
}

function chip(label: string, color = colors.muted, key?: string): ReactNode {
  return h("span", {
    key: key ?? label,
    style: {
      display: "inline-flex",
      boxSizing: "border-box",
      minWidth: 0,
      maxWidth: "100%",
      alignItems: "center",
      border: `1px solid ${color}`,
      borderRadius: 999,
      padding: "2px 7px",
      color,
      background: `color-mix(in srgb, ${color} 8%, transparent)`,
      ...monoStyle,
      fontSize: 10,
      lineHeight: 1.5,
      overflowWrap: "anywhere",
    },
  }, label);
}

function unavailable(label: string): ReactNode {
  return h("div", {
    "data-unavailable": label,
    style: { padding: 14, color: colors.muted, fontStyle: "italic" },
  }, `${label} unavailable`);
}

function panel(title: string, body: ReactNode, options: {
  readonly key?: string;
  readonly subtitle?: ReactNode;
  readonly bodyStyle?: CSSProperties;
} = {}): ReactNode {
  return h("section", { key: options.key ?? title, style: panelStyle },
    h("header", { style: panelHeaderStyle },
      h("strong", { style: { fontSize: 12, letterSpacing: ".025em" } }, title),
      options.subtitle === undefined
        ? null
        : h("span", { style: { minWidth: 0, maxWidth: "100%", color: colors.muted, fontSize: 10, overflowWrap: "anywhere", ...monoStyle } }, options.subtitle)),
    h("div", { style: options.bodyStyle ?? scrollBodyStyle }, body),
  );
}

function mediaTile(
  robot: RobotViewSnapshot,
  kind: RobotMediaKind,
  label: string,
  loadError?: string,
  selection?: { readonly source: RobotMediaSource | undefined; readonly control: ReactNode },
): ReactNode {
  const status = loadError ? "load-error" : cameraFrameStatus(selection ? { ...robot, media: selection.source ? [selection.source] : [] } : robot, kind);
  const body = !robot.availability.media
    ? unavailable(label)
    : (() => {
  const source = selection ? selection.source : robot.media.find((candidate) => candidate.kind === kind);
  if (source === undefined) return unavailable(`${label} frame`);
  return h(Fragment, null,
    mediaElement(robot, source, label),
    h("span", {
      style: {
        position: "relative",
        display: "block",
        padding: "5px 8px 6px",
        color: "#aeb7c5",
        background: colors.image,
        fontSize: 9,
        ...monoStyle,
      },
    }, cameraFrameProvenance(source)),
    loadError ? h("div", { role: "status", style: { color: "#f0b84b", padding: "4px 8px", fontSize: 10 } }, loadError) : null);
    })();
  return h("figure", {
    "data-clawspine-camera-tile": kind,
    style: {
      minWidth: 0,
      margin: 0,
      overflow: "hidden",
      border: "1px solid #2c3440",
      borderRadius: 11,
      background: colors.image,
      boxShadow: "0 6px 20px rgba(18, 24, 33, .12)",
    },
  },
  h("figcaption", {
    style: {
      display: "flex",
      alignItems: "center",
      gap: 6,
      justifyContent: "space-between",
      minHeight: 35,
      padding: "0 9px",
      color: "#f4f7fb",
      fontSize: 11,
      fontWeight: 650,
    },
  }, selection?.control ?? h("span", { title: label, style: { minWidth: 0, overflowWrap: "normal" } }, label),
  chip(status === "no-frame" ? "NO FRAME" : status.toUpperCase(),
    status === "live" ? kind === "depth" ? "#9a82ff" : "#55d98b"
      : status === "load-error" ? "#f4707a" : status === "stale" || status === "resync" ? "#efb14f" : "#9da8ba")),
  h("div", { style: { position: "relative", minHeight: 128, background: "#10151c" } }, body),
  );
}

/** Select one real RGB sensor without assigning simulator cameras another modality. */
export function RgbCameraTile({ robot, label, loadError }: {
  readonly robot: RobotViewSnapshot; readonly label: string; readonly loadError?: string;
}): ReactNode {
  const [selected, setSelected] = useState<string>();
  const cameras = robot.media.filter(source => source.kind === "rgb").map((source, index) => ({
    source, id: source.cameraId ?? `rgb:${index}`, label: source.cameraId ?? `RGB camera ${index + 1}`,
  }));
  const current = cameras.find(camera => camera.id === selected) ?? cameras[0];
  if (current === undefined || cameras.length < 2) return mediaTile(robot, "rgb", label, loadError);
  return mediaTile(robot, "rgb", `RGB · ${current.label}`, loadError, { source: current.source,
    control: h("select", { "aria-label": "RGB camera", "data-clawspine-camera-selector": "rgb", value: current.id,
      onChange: (event: ChangeEvent<HTMLSelectElement>) => setSelected(event.currentTarget.value),
      style: { minWidth: 0, maxWidth: "100%", border: 0, background: colors.image, color: "#f4f7fb", font: "inherit", cursor: "pointer" },
    }, cameras.map(camera => h("option", { key: camera.id, value: camera.id }, camera.label))),
  });
}

/** Presentation only: a frame badge never grants or withdraws robot authority. */
function RealSenseView({ robot, showDepth }: { robot: RobotViewSnapshot; showDepth: boolean }): ReactNode {
  const [choice, setChoice] = useState("main");
  const available = robot.media.find(frame => frame.kind === "rgb");
  const hasIr = available?.cameraId === "RealSense D435 IR";
  const selected = choice === "main" || (choice === "depth" && !showDepth) ? (hasIr ? "ir" : "rgb") : choice;
  const kind = selected === "depth" ? "depth" : "rgb";
  const source = robot.media.find(frame => frame.kind === kind && frame.cameraId === `RealSense D435 ${selected.toUpperCase()}`);
  const control = h("select", { "aria-label": "RealSense stream", value: selected,
    onChange: (event: ChangeEvent<HTMLSelectElement>) => setChoice(event.currentTarget.value),
  }, h("option", { value: "rgb" }, "RealSense D435 RGB"), showDepth ? h("option", { value: "depth" }, "RealSense D435 Depth") : null,
  hasIr || selected === "ir" ? h("option", { value: "ir" }, "RealSense D435 IR") : null);
  return mediaTile(robot, kind, source?.cameraId ?? `RealSense D435 ${selected.toUpperCase()}`, undefined, { source, control });
}

export function cameraFrameStatus(
  robot: RobotViewSnapshot,
  kind: RobotMediaKind,
  now = Date.now(),
): "no-frame" | "resync" | "frame" | "stale" | "live" {
  const frame = robot.media.find((source) => source.kind === kind);
  if (!robot.availability.media || frame === undefined) return "no-frame";
  if (!robot.synchronized) return "resync";
  if (frame.capturedAtMs === undefined) return "frame";
  if (frame.capturedAtMs - now > 2_000) return "resync";
  return now - frame.capturedAtMs > 2_000 ? "stale" : "live";
}

/** A capture-time label is evidence about a frame, never about task success. */
export function cameraFrameProvenance(source: RobotMediaSource): string {
  return [
    `${source.width ?? "?"}×${source.height ?? "?"}`,
    source.capturedAtMs === undefined ? "capture time unreported" : timestamp(source.capturedAtMs),
    ...(source.simTimeS === undefined ? [] : [`sim ${source.simTimeS.toFixed(3)} s`]),
    ...(source.sequence === undefined ? [] : [`frame ${source.sequence}`]),
    ...(source.cameraId === undefined ? [] : [source.cameraId]),
    ...(source.kind !== "depth" || source.depthRangeM === undefined ? [] : [
      `${source.depthRangeM.method?.startsWith("sampled-") ? "auto display" : "display"} ${source.depthRangeM.near.toFixed(2)}–${source.depthRangeM.far.toFixed(2)} m · near white / far black`,
    ]),
  ].join(" · ");
}

/** Do not imply synchronized camera observations just because both URLs exist. */
export function cameraPairStatus(robot: RobotViewSnapshot): "unavailable" | "unverified" | "mismatch" | "synchronized" {
  const first = robot.media.find((source) => source.kind === "rgb");
  const third = robot.media.find((source) => source.kind === "third-person");
  if (!robot.availability.media || first === undefined || third === undefined) return "unavailable";
  if (first.episodeId === undefined || third.episodeId === undefined
    || first.sequence === undefined || third.sequence === undefined
    || first.simTimeS === undefined || third.simTimeS === undefined
    || first.capturedAtMs === undefined || third.capturedAtMs === undefined) return "unverified";
  return first.episodeId === third.episodeId && first.sequence === third.sequence
    && first.simTimeS === third.simTimeS && first.capturedAtMs === third.capturedAtMs
    ? "synchronized" : "mismatch";
}

function mediaElement(robot: RobotViewSnapshot, source: RobotMediaSource, label: string): ReactNode {
  if (!source.mediaType.startsWith("image/") && source.mediaType !== "image/*") {
    return h("a", {
      href: source.url,
      target: "_blank",
      rel: "noreferrer",
      style: { color: colors.accent },
    }, `Open ${label} media`);
  }
  return h("img", {
    src: source.url,
    "data-clawspine-camera-image": source.kind,
    "data-clawspine-camera-id": source.cameraId,
    "data-clawspine-frame-sequence": source.sequence,
    "data-clawspine-frame-episode": source.episodeId,
    alt: `${robot.robotId} ${label}`,
    draggable: false,
    style: {
      display: "block",
      width: "100%",
      height: robot.media.some(frame => frame.kind === "third-person") ? "auto" : 150,
      ...(robot.media.some(frame => frame.kind === "third-person") ? { aspectRatio: "4 / 3" } : {}),
      objectFit: "contain",
    },
  });
}

function poseView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.pose || robot.pose === undefined) return unavailable("Pose");
  const pose = robot.pose;
  const values: Array<[string, string]> = [
    ["frame", pose.frame ?? "unspecified"],
    ["x", pose.x.toFixed(3)],
    ["y", pose.y.toFixed(3)],
    ...(pose.z === undefined ? [] : [["z", pose.z.toFixed(3)] as [string, string]]),
    ...(pose.yaw === undefined ? [] : [["yaw", `${pose.yaw.toFixed(3)} rad`] as [string, string]]),
  ];
  const hasQuaternion = pose.qx !== undefined && pose.qy !== undefined
    && pose.qz !== undefined && pose.qw !== undefined;
  if (hasQuaternion) values.push(["quaternion", `[${pose.qx!.toFixed(3)}, ${pose.qy!.toFixed(3)}, ${pose.qz!.toFixed(3)}, ${pose.qw!.toFixed(3)}]`]);
  return h("div", { style: { display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: "7px 12px" } },
    values.flatMap(([key, value]) => [
      h("span", { key: `${key}:label`, style: { color: colors.muted } }, key),
      h("code", { key: `${key}:value`, style: { minWidth: 0, overflowWrap: "anywhere", ...monoStyle } }, value),
    ]),
  );
}

function topicView(values: readonly RosTopicHealth[], available: boolean, label = "ROS topic"): ReactNode {
  if (!available) return unavailable(`${label} health`);
  if (values.length === 0) return unavailable(`${label} reports`);
  return h("div", null, values.map((topic) => topicRow(topic)));
}

function topicRow(topic: RosTopicHealth): ReactNode {
  const color = statusColor(topic.status);
  return h("div", {
    key: topic.name,
    style: {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1fr) auto",
      gap: "3px 10px",
      padding: "7px 2px",
      borderBottom: `1px solid ${colors.border}`,
    },
  },
  h("code", { style: { ...monoStyle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: topic.name }, topic.name),
  chip(topic.status, color),
  h("span", { style: { color: colors.muted, fontSize: 10 } }, topic.reason ?? ""),
  h("span", { style: { color: colors.muted, fontSize: 10, textAlign: "right", ...monoStyle } }, [
    topic.rateHz === undefined ? null : `${topic.rateHz.toFixed(1)} Hz`,
    topic.ageMs === undefined ? null : `${Math.round(topic.ageMs)} ms old`,
  ].filter(Boolean).join(" · ") || "—"));
}

function safetyView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.safety || robot.safety === undefined) return unavailable("Safety state");
  const color = statusColor(robot.safety.state);
  return h("div", null,
    h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } },
      h("span", { style: { flex: "none", width: 9, height: 9, borderRadius: "50%", background: color, boxShadow: `0 0 10px ${color}` } }),
      h("strong", { style: { color, fontSize: 16, ...monoStyle } }, robot.safety.state),
      robot.safety.intentKernelStatus === undefined ? null : chip(
        `Intent Kernel ${robot.safety.intentKernelStatus}`,
        robot.safety.intentKernelStatus === "ready" ? colors.safe : colors.warning,
      )),
    robot.safety.reason === undefined ? null : h("div", { style: { marginTop: 8 } }, robot.safety.reason),
    robot.safety.hrLivenessTimeoutMs === undefined ? null : h("div", {
      style: { marginTop: 7, color: colors.muted, fontSize: 10, ...monoStyle },
    }, `Safety HR heartbeat ${robot.safety.hrHeartbeatAgeMs === undefined ? "unavailable" : `${robot.safety.hrHeartbeatAgeMs}ms old`} · limit ${robot.safety.hrLivenessTimeoutMs}ms${robot.safety.hrProbeInFlight === true ? " · startup/recovery canary active" : ""}${robot.safety.bootSafetyCanaryCompleted === false ? " · canary pending" : ""}`),
    h("div", { style: { marginTop: 7, color: colors.muted, fontSize: 10 } }, `updated ${timestamp(robot.safety.updatedAtMs)}`),
  );
}

function locksView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.resourceLocks) return unavailable("Resource locks");
  if (robot.resourceLocks.length === 0) {
    return h("div", { style: { color: colors.safe } }, "No held actuator resources");
  }
  return h("div", null, robot.resourceLocks.map((lock) => h("div", {
    key: lock.resource,
    style: { padding: "6px 0", borderBottom: `1px solid ${colors.border}` },
  },
  h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 } },
    h("strong", null, lock.resource),
    chip(lock.priorityTier ?? "priority unknown", colors.warning)),
  h("code", { style: { display: "block", marginTop: 3, color: colors.muted, overflowWrap: "anywhere", ...monoStyle } }, lock.holderCommandId ?? "holder command unavailable"),
  h("span", { style: { color: colors.muted, fontSize: 10 } }, `${lock.preemptible === undefined ? "preemption unknown" : lock.preemptible ? "preemptible" : "non-preemptible"} · acquired ${timestamp(lock.acquiredAtMs)}`))));
}

function agentsView(values: readonly AgentLifecycleView[], available: boolean): ReactNode {
  if (!available) return unavailable("Mission / HR state");
  if (values.length === 0) return unavailable("Mission / HR reports");
  return h("div", null, values.map((agent) => h("div", {
    key: agent.pluginId,
    style: { padding: "7px 0", borderBottom: `1px solid ${colors.border}` },
  },
  h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 } },
    h("strong", null, agent.pluginId),
    chip(agent.status, statusColor(agent.status))),
  h("div", { style: { display: "flex", flexWrap: "wrap", gap: 5, marginTop: 4 } },
    chip(agent.kind, agent.kind === "mission" ? colors.accent : colors.purple),
    agent.runId === undefined ? null : chip(`run ${agent.runId}`, colors.warning)),
  agent.summary === undefined ? null : h("div", { style: { marginTop: 4, color: colors.muted } }, agent.summary))));
}

function invocationView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.invocations) return unavailable("Invocation state");
  const values = [
    ...(robot.currentInvocation === undefined ? [] : [robot.currentInvocation]),
    ...robot.invocationHistory.slice(-12).reverse(),
  ];
  if (values.length === 0) return unavailable("Invocation reports");
  return h("div", null, values.map((value, index) => invocationRow(value, index === 0 && robot.currentInvocation !== undefined)));
}

function invocationRow(value: InvocationView, current: boolean): ReactNode {
  return h("div", {
    key: `${value.commandId}:${value.runId}:${current ? "active" : "history"}`,
    style: {
      padding: "7px 0 8px 8px",
      borderBottom: `1px solid ${colors.border}`,
      borderLeft: `3px solid ${current ? colors.warning : statusColor(value.status)}`,
    },
  },
  h("div", { style: { display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8 } },
    h("strong", null, value.toolName ?? "unknown tool"),
    chip(value.status, statusColor(value.status))),
  h("code", { style: { display: "block", marginTop: 3, color: colors.muted, overflowWrap: "anywhere", ...monoStyle } }, value.commandId),
  h("div", { style: { color: colors.muted, marginTop: 2, fontSize: 10 } },
    `${value.sourceAgentId ?? "source unavailable"} · run ${value.runId} · ${duration(value.startedAtMs, value.completedAtMs)}`),
  value.reason === undefined ? null : h("div", { style: { marginTop: 3, color: colors.danger } }, value.reason));
}

function currentInvocationProgressView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.invocations) return unavailable("Invocation state");
  const invocation = robot.currentInvocation;
  const progress = robot.lastProgress;
  if (invocation === undefined && progress === undefined) return unavailable("Tool progress");
  const fraction = progress?.progress === undefined
    ? undefined
    : Math.max(0, Math.min(1, progress.progress));
  return h("div", {
    "data-clawspine-progress-grid": "true",
    style: {
      display: "grid",
      gridTemplateColumns: "minmax(0, 1fr) minmax(120px, .8fr)",
      gap: 14,
      alignItems: "center",
    },
  },
  h("div", { style: { minWidth: 0 } },
    h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 } },
      h("span", {
        style: {
          display: "grid",
          flex: "none",
          width: 25,
          height: 25,
          placeItems: "center",
          borderRadius: "50%",
          color: colors.accent,
          background: "var(--dsw-alias-state-business-tertiary, #eef4ff)",
          fontWeight: 800,
        },
      }, "▶"),
      h("strong", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, invocation?.toolName ?? progress?.message ?? "Tool progress"),
      invocation === undefined ? null : chip(invocation.status, statusColor(invocation.status))),
    h("div", { style: { marginTop: 5, paddingLeft: 33, color: colors.muted, fontSize: 10 } },
      progress?.message ?? (invocation === undefined ? "Awaiting invocation details" : `${invocation.sourceAgentId ?? "source unavailable"} · run ${invocation.runId}`)),
    invocation === undefined ? null : h("code", {
      style: { display: "block", marginTop: 3, paddingLeft: 33, color: colors.muted, overflowWrap: "anywhere", ...monoStyle, fontSize: 9 },
    }, invocation.commandId)),
  h("div", null,
    h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8, color: colors.secondary, fontSize: 10 } },
      h("span", null, progress === undefined ? "Execution" : `seq ${progress.sequence}`),
      h("strong", { style: { color: colors.text, ...monoStyle } }, fraction === undefined ? "RUNNING" : `${Math.round(fraction * 100)}%`)),
    h("div", { style: { height: 6, marginTop: 7, overflow: "hidden", borderRadius: 999, background: colors.raised } },
      h("div", {
        style: {
          width: fraction === undefined ? "34%" : `${fraction * 100}%`,
          height: "100%",
          borderRadius: 999,
          background: `linear-gradient(90deg, ${colors.accent}, #64a8ff)`,
        },
      })),
    h("div", { style: { display: "flex", justifyContent: "space-between", marginTop: 5, color: colors.muted, fontSize: 9, ...monoStyle } },
      h("span", null, invocation === undefined ? "—" : duration(invocation.startedAtMs, invocation.completedAtMs)),
      h("span", null, progress === undefined ? "" : timestamp(progress.timestampMs)))),
  progress?.data === undefined ? null : h("pre", {
    style: {
      gridColumn: "1 / -1",
      margin: 0,
      padding: "7px 9px",
      overflow: "auto",
      borderRadius: 7,
      color: colors.muted,
      background: colors.raised,
      whiteSpace: "pre-wrap",
      ...monoStyle,
      fontSize: 9,
    },
  }, formatValue(progress.data)),
  );
}

function agentsByKindView(
  values: readonly AgentLifecycleView[],
  available: boolean,
  kind: "mission" | "high-reflex",
): ReactNode {
  if (!available) return unavailable(kind === "mission" ? "Mission state" : "HR state");
  const filtered = values.filter((agent) => kind === "mission" ? agent.kind === "mission" : agent.kind !== "mission");
  if (filtered.length === 0) return unavailable(kind === "mission" ? "Mission reports" : "HR reports");
  return agentsView(filtered, true);
}

function collapsiblePanel(title: string, body: ReactNode, subtitle?: ReactNode): ReactNode {
  return h("details", {
    style: { ...panelStyle, marginTop: 9 },
  },
  h("summary", {
    style: {
      boxSizing: "border-box",
      minHeight: 38,
      padding: "10px 12px",
      cursor: "pointer",
      color: colors.secondary,
      fontSize: 11,
      fontWeight: 650,
    },
  }, title, subtitle === undefined ? null : h("span", { style: { float: "right", color: colors.muted, fontWeight: 400, ...monoStyle } }, subtitle)),
  h("div", { style: { ...scrollBodyStyle, borderTop: `1px solid ${colors.border}` } }, body));
}

function blackboardView(robot: RobotViewSnapshot): ReactNode {
  if (!robot.availability.blackboard || robot.blackboard === undefined) return unavailable("Blackboard");
  const entries = flattenBlackboard(robot.blackboard);
  if (entries.length === 0) return unavailable("Blackboard entries");
  return h("div", {
    style: { display: "flex", flexWrap: "wrap", gap: "6px 14px", alignItems: "flex-start" },
  }, entries.map((entry) => h("span", {
    key: entry.key,
    style: { minWidth: 0, overflowWrap: "anywhere", ...monoStyle, fontSize: 10 },
  },
  h("span", { style: { color: entry.key.startsWith("_") ? colors.accent : colors.muted } }, entry.key),
  h("span", { style: { color: colors.muted } }, " = "),
  h("span", null, formatValue(entry.value)))));
}

export interface RobotDashboardContentOptions {
  readonly nativeSession?: boolean;
  readonly showDepth?: boolean;
  /** Opens the fullscreen 3D robot state view owned by the enclosing view. */
  readonly onExpandRobotView?: () => void;
  /** True while the fullscreen view owns the single live WebGL scene. */
  readonly robotViewExpanded?: boolean;
  readonly arenaCameras?: boolean;
  readonly cameraLoadErrors?: Readonly<Partial<Record<RobotMediaKind, string>>>;
}

/** Pure robot-content renderer, separated from transport so presentation can be tested. */
export function renderRobotDashboard(
  robot: RobotViewSnapshot,
  content: RobotDashboardContentOptions = {},
): ReactNode {
  const arenaCameras = content.arenaCameras ?? robot.media.some((source) => source.kind === "third-person");
  const showDepth = content.showDepth !== false;
  const realSense = robot.media.some(source => source.cameraId?.startsWith("RealSense D435"));
  const pairStatus = cameraPairStatus(robot);
  const robotTile = h("div", { "data-clawspine-robot-tile": "true", style: { display: "grid", minWidth: 0 } }, h(Robot3DTile, {
    key: "robot-3d",
    robot,
    suspended: content.robotViewExpanded === true,
    ...(content.onExpandRobotView === undefined ? {} : { onExpand: content.onExpandRobotView }),
  }));
  return h("div", {
    "data-clawspine-dashboard-container": "true",
    style: { minWidth: 0, containerType: "inline-size", containerName: "clawspine-dashboard" },
  },
    h("div", {
      "data-clawspine-media-grid": arenaCameras ? "arena" : "true",
      style: arenaCameras ? { ...topGridStyle, gridTemplateColumns: "repeat(2, minmax(0, 1fr))" } : topGridStyle,
    },
      realSense ? h(RealSenseView, { robot, showDepth }) : robot.media.filter(source => source.kind === "rgb").length > 1
        ? h(RgbCameraTile, { key: robot.robotId, robot, label: "RGB Camera", ...(content.cameraLoadErrors?.rgb ? { loadError: content.cameraLoadErrors.rgb } : {}) })
        : mediaTile(robot, "rgb", arenaCameras ? "First person · G1 head" : robot.media.find(source => source.kind === "rgb")?.cameraId ?? "RGB Camera · Front", content.cameraLoadErrors?.rgb),
      arenaCameras ? mediaTile(robot, "third-person", "Third person · Isaac scene", content.cameraLoadErrors?.["third-person"]) : showDepth && !realSense ? mediaTile(robot, "depth", "Depth · Front", content.cameraLoadErrors?.depth) : null,
      arenaCameras ? null : robotTile,
    ),
    arenaCameras ? h("div", {
      "data-clawspine-depth-geometry-grid": "true",
      style: { display: "grid", gridTemplateColumns: showDepth ? "repeat(2, minmax(0, 1fr))" : "minmax(0, 1fr)", gap: 9, marginTop: 9 },
    }, showDepth ? mediaTile(robot, "depth", "Depth · G1 head", content.cameraLoadErrors?.depth) : null, robotTile) : null,
    arenaCameras ? h("div", {
      "data-clawspine-camera-pair": pairStatus,
      style: { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 7, fontSize: 10, color: colors.muted },
    }, chip(`CAMERA PAIR ${pairStatus.toUpperCase()}`, pairStatus === "synchronized" ? colors.safe : colors.warning),
    h("span", null, `${robot.joints.length} measured joints · camera images are rendered by Isaac; task results require physical evidence`),
    h("span", { style: monoStyle }, `episode ${robot.media.find((source) => source.kind === "rgb")?.episodeId ?? "unreported"}`)) : null,
    !arenaCameras && robot.joints.length > 0 ? panel("Joint positions", h("div", {
      style: { display: "flex", flexWrap: "wrap", gap: 12, ...monoStyle },
    }, robot.joints.map(joint => h("span", { key: joint.name }, `${joint.name} ${(joint.position * 180 / Math.PI).toFixed(2)}°`)))) : null,
    h("div", { style: operationsGridStyle },
      panel(content.nativeSession ? "Safety / Human rules" : "Safety Supervisor", safetyView(robot), { bodyStyle: { padding: 11 } }),
      panel("Pose · World", poseView(robot), { bodyStyle: { padding: 11 } }),
      robot.simulatorStreams === undefined
        ? panel("ROS 2 health", topicView(robot.rosTopics, robot.availability.rosTopics), {
          subtitle: robot.availability.rosTopics ? `${robot.rosTopics.length} topics` : "unavailable",
        })
        : panel("Simulator streams", topicView(robot.simulatorStreams, true, "Simulator stream"), {
          subtitle: `${robot.simulatorStreams.length} direct streams · not ROS`,
        }),
      panel("Resource locks", locksView(robot), {
        subtitle: robot.availability.resourceLocks ? `${robot.resourceLocks.length} held` : "unavailable",
      }),
    ),
    h("div", { style: { marginTop: 9 } }, panel(content.nativeSession ? "Execution / Progress" : "Current Invocation / Progress", currentInvocationProgressView(robot), {
      subtitle: robot.currentInvocation?.runId === undefined ? "live" : `run ${robot.currentInvocation.runId}`,
      bodyStyle: { padding: 12 },
    })),
    content.nativeSession ? null : h("div", { style: operationsGridStyle },
      panel("Mission Status", agentsByKindView(robot.agents, robot.availability.agents, "mission"), {
        subtitle: robot.availability.agents ? "domain state" : "unavailable",
      }),
      panel("High Reflex Status", agentsByKindView(robot.agents, robot.availability.agents, "high-reflex"), {
        subtitle: robot.availability.agents ? `${robot.agents.filter((agent) => agent.kind !== "mission").length} HR` : "unavailable",
      })),
    collapsiblePanel("Invocation history", invocationView(robot), robot.availability.invocations ? `${robot.invocationHistory.length} recorded` : "unavailable"),
    collapsiblePanel("Blackboard", blackboardView(robot), robot.availability.blackboard ? `revision ${robot.revision}` : "unavailable"),
  );
}

/**
 * Create the official main-content Dashboard view registered as a native
 * `conversation.view` tab. It reuses DSH Connection RPC and never creates a
 * second WebSocket, transcript, Agent loop, or floating menu.
 */
export function createRobotDashboardView(
  ctx: ClawSpineClientContext,
  options: RobotDashboardViewOptions = {},
) {
  const rpc = new RobotViewRpcClient(ctx.connection.rpc);
  const nativeTarget = parseNativeSessionFragment(globalThis.location?.hash ?? "");

  return function RobotDashboardView({ sessionId, visible = true, robotId, onClose }: RobotDashboardViewProps): ReactNode {
    const [state, dispatch] = useReducer(robotViewReducer, INITIAL_ROBOT_VIEW_STATE);
    const [robotViewExpanded, setRobotViewExpanded] = useState(false);
    const settings = useRobotSettings(ctx.connection.rpc);
    const nativeSession = (!!nativeTarget && nativeTarget.sessionId === sessionId)
      || state.nativeSessions?.some((binding) => binding.sessionId === sessionId) === true;
    const robot = robotId === undefined ? selectedRobot(state) : state.robots.find((robot) => robot.robotId === robotId);
    const cameraPresentation = useCameraPresentation(robot, visible);
    const close = onClose ?? options.onClose;

    useEffect(() => {
      if (!visible) {
        setRobotViewExpanded(false);
        return;
      }
      const controller = new AbortController();
      dispatch({ type: "loading" });
      void (async () => {
        let initialized = false;
        let cursor = 0;
        while (!controller.signal.aborted) {
          try {
          const directory = initialized
              ? await rpc.watch(cursor, controller.signal)
              : await rpc.list(controller.signal);
            if (controller.signal.aborted) break;
            initialized = true;
            cursor = directory.cursor;
            dispatch({ type: "snapshot", directory });
          } catch (error) {
            if (controller.signal.aborted) break;
            dispatch({
              type: "failed",
              message: error instanceof Error ? error.message : "Robot Dashboard connection failed",
            });
            await delay(1_000, controller.signal);
            initialized = false;
          }
        }
      })();
      return () => controller.abort();
    }, [visible]);

    if (!visible) return null;

    const synchronized = robot?.synchronized === true && state.phase === "live";
    const liveLabel = state.phase === "error" ? "DISCONNECTED"
      : !state.telemetryAvailable ? "OFFLINE"
        : !synchronized ? "RESYNC"
          : robot !== undefined && Date.now() - robot.observedAtMs > 5_000 ? "STALE" : "LIVE";
    const liveColor = liveLabel === "DISCONNECTED" ? colors.danger : !state.telemetryAvailable
      ? colors.muted
      : liveLabel === "LIVE" ? colors.safe : colors.warning;
    return h("main", {
      style: options.mode === "split" ? { ...pageStyle, padding: "12px 11px 24px" } : pageStyle,
      "data-clawspine-dashboard": "true",
      "data-clawspine-dashboard-mode": options.mode ?? "tab",
      "data-session-id": sessionId,
    },
    h("style", { "data-clawspine-dashboard-responsive": "true" }, responsiveStyles),
    h("header", {
      style: {
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        marginBottom: 10,
      },
    },
    h("div", { style: { minWidth: 0 } },
      h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } },
        h("span", {
          style: {
            display: "grid",
            width: 28,
            height: 28,
            placeItems: "center",
            borderRadius: 8,
            color: colors.accent,
            background: "var(--dsw-alias-state-business-tertiary, #eef4ff)",
          },
        }, robotIcon(17)),
        h("h2", { style: { margin: 0, fontSize: options.mode === "split" ? 14 : 17 } }, robot === undefined ? "G1 Robot Dashboard" : `${robotDisplayName(robot.robotId)} Dashboard`),
        robot?.safety === undefined ? null : chip(robot.safety.state, statusColor(robot.safety.state))),
      h("div", { style: { marginTop: 3, color: colors.muted, fontSize: 10, ...monoStyle } },
        robot === undefined
          ? `session ${sessionId}`
          : `${robot.robotId} · rev ${robot.revision} · ${timestamp(robot.observedAtMs)}`)),
    h("div", { style: { display: "flex", alignItems: "center", gap: 7 } },
      !nativeSession ? null : h(NativeRobotControls, { key: sessionId, rpc: ctx.connection.rpc, latched: robot?.safety?.state === "ESTOP_LATCHED" }),
      h("span", { style: { display: "inline-flex", alignItems: "center", gap: 5, color: liveColor, fontSize: 10, fontWeight: 650 } },
        h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: liveColor } }),
        liveLabel),
    state.robots.length <= 1 || robotId !== undefined ? null : h("label", { style: { color: colors.muted, fontSize: 10 } },
      h("select", {
        value: state.selectedRobotId,
        onChange: (event: { currentTarget: { value: string } }) => dispatch({ type: "select", robotId: event.currentTarget.value }),
        style: {
          marginLeft: 5,
          border: `1px solid ${colors.border}`,
          borderRadius: 6,
          padding: "5px 7px",
          color: colors.text,
          background: colors.panel,
        },
      }, state.robots.map((candidate) => h("option", { key: candidate.robotId, value: candidate.robotId }, candidate.robotId)))),
    robot === undefined ? null : h("button", {
      type: "button",
      "aria-label": "Open the fullscreen 3D robot state view",
      title: "Fullscreen 3D robot state (point cloud and semantic anchors)",
      "data-clawspine-dashboard-expand": "true",
      style: {
        display: "grid",
        width: 28,
        height: 28,
        padding: 0,
        placeItems: "center",
        border: `1px solid ${colors.border}`,
        borderRadius: 8,
        color: colors.secondary,
        background: colors.panel,
        cursor: "pointer",
      },
      onClick: () => setRobotViewExpanded(true),
    }, h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
      h("path", {
        d: "M9.5 2h4.5v4.5M6.5 14H2V9.5M14 2l-5 5M2 14l5-5",
        stroke: "currentColor",
        strokeWidth: 1.4,
        strokeLinecap: "round",
      }))),
    close === undefined ? null : h("button", {
      type: "button",
      "aria-label": "Close split Dashboard",
      title: "Close split Dashboard",
      style: {
        display: "grid",
        width: 28,
        height: 28,
        padding: 0,
        placeItems: "center",
        border: `1px solid ${colors.border}`,
        borderRadius: 8,
        color: colors.secondary,
        background: colors.panel,
        cursor: "pointer",
        fontSize: 17,
      },
      onClick: close,
    }, "×")),
    ),
    state.error === undefined ? null : h("div", {
      role: "status",
      style: { marginBottom: 10, padding: "8px 10px", border: `1px solid ${colors.danger}`, borderRadius: 7, color: colors.danger },
    }, state.error),
    robot === undefined
      ? h("section", { style: { ...panelStyle, padding: 22, color: colors.muted } },
        state.phase === "loading"
          ? "Loading ClawSpine telemetry…"
          : state.telemetryAvailable
            ? "No robot snapshots are currently published."
            : "ClawSpine telemetry provider unavailable. Install or start a platform telemetry plugin.")
      : h(Fragment, null,
        renderRobotDashboard(cameraPresentation === undefined ? robot : { ...robot, media: cameraPresentation.media, synchronized }, {
          showDepth: settings.settings?.dashboard.showDepth ?? true,
          nativeSession,
          onExpandRobotView: () => setRobotViewExpanded(true),
          robotViewExpanded,
          ...(cameraPresentation === undefined ? {} : { arenaCameras: true, cameraLoadErrors: cameraPresentation.errors }),
        }),
        // One WebGL scene at a time: the tile releases its context while the
        // overlay owns the scene.
        !robotViewExpanded ? null : h(Robot3DOverlay, {
          robot,
          onClose: () => setRobotViewExpanded(false),
        })));
  };
}
