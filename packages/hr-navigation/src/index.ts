import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import { defineAgentPlugin, defineTerminalResult } from "@clawspine/dsh-runtime";
import { Schema } from "@clawspine/dsh-runtime/compat";

export const name = "clawspine-hr-navigation";
export const inject = ["clawspineDsh"] as const;
export interface Config { readonly unifiedSkills?: boolean; }
export const Config: Schema<Config> = Schema.object({ unifiedSkills: Schema.boolean().default(false) }) as Schema<Config>;

export interface FinalPose {
  readonly frame: string;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
}

export interface NavigationComplete {
  readonly runId: string;
  readonly status: "arrived" | "blocked" | "failed";
  readonly finalPose: FinalPose;
  readonly reason: string;
}

export interface ObservedObject {
  readonly label: string;
  readonly confidence: number;
}

export interface FreeSpaceRegion {
  readonly direction: string;
  readonly clearanceMeters: number;
}

export interface VisionHazard {
  readonly kind: string;
  readonly severity: "low" | "medium" | "high" | "critical";
  readonly description: string;
}

export interface VisionObservation {
  readonly runId: string;
  readonly objects: readonly ObservedObject[];
  readonly freeSpace: readonly FreeSpaceRegion[];
  readonly hazards: readonly VisionHazard[];
  readonly confidence: number;
}

declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap {
    "navigation-complete": NavigationComplete;
    "vision-observation": VisionObservation;
  }
}

export const navigationCompleteContract = defineTerminalResult({
  name: "navigation-complete",
  toolName: "navigation_complete",
  description: "Commit the terminal navigation outcome and final robot pose.",
  parameters: {
    type: "object",
    properties: {
      runId: { type: "string" },
      status: { type: "string", enum: ["arrived", "blocked", "failed"] },
      finalPose: {
        type: "object",
        properties: {
          frame: { type: "string", description: "Original coordinate frame returned by the latest read_pose." },
          x: { type: "number", description: "Position x in meters, copied from the latest read_pose." },
          y: { type: "number", description: "Position y in meters, copied from the latest read_pose." },
          yaw: { type: "number", description: "Yaw in radians, copied from the latest read_pose.yaw_rad, never yaw_deg." },
        },
        required: ["frame", "x", "y", "yaw"],
        additionalProperties: false,
      },
      reason: { type: "string" },
    },
    required: ["runId", "status", "finalPose", "reason"],
    additionalProperties: false,
  },
  correlationField: "runId",
  correlate(parameters) { return (parameters as NavigationComplete).runId; },
  parse(parameters) {
    const value = parameters as NavigationComplete;
    return {
      runId: value.runId,
      status: value.status,
      finalPose: { ...value.finalPose },
      reason: value.reason,
    };
  },
});

export const visionObservationContract = defineTerminalResult({
  name: "vision-observation",
  toolName: "vision_observation",
  description: "Commit a grounded VLM observation for the active vision run.",
  parameters: {
    type: "object",
    properties: {
      runId: { type: "string" },
      objects: {
        type: "array",
        items: {
          type: "object",
          properties: {
            label: { type: "string" },
            confidence: { type: "number" },
          },
          required: ["label", "confidence"],
          additionalProperties: false,
        },
      },
      freeSpace: {
        type: "array",
        items: {
          type: "object",
          properties: {
            direction: { type: "string" },
            clearanceMeters: { type: "number" },
          },
          required: ["direction", "clearanceMeters"],
          additionalProperties: false,
        },
      },
      hazards: {
        type: "array",
        items: {
          type: "object",
          properties: {
            kind: { type: "string" },
            severity: { type: "string", enum: ["low", "medium", "high", "critical"] },
            description: { type: "string" },
          },
          required: ["kind", "severity", "description"],
          additionalProperties: false,
        },
      },
      confidence: { type: "number" },
    },
    required: ["runId", "objects", "freeSpace", "hazards", "confidence"],
    additionalProperties: false,
  },
  correlationField: "runId",
  correlate(parameters) { return (parameters as VisionObservation).runId; },
  parse(parameters) {
    const value = parameters as VisionObservation;
    const confidences = [value.confidence, ...value.objects.map((item) => item.confidence)];
    if (confidences.some((confidence) => confidence < 0 || confidence > 1)) {
      throw new RangeError("vision confidence values must be between 0 and 1");
    }
    if (value.freeSpace.some((region) => region.clearanceMeters < 0)) {
      throw new RangeError("free-space clearance cannot be negative");
    }
    return {
      runId: value.runId,
      objects: value.objects.map((item) => ({ ...item })),
      freeSpace: value.freeSpace.map((region) => ({ ...region })),
      hazards: value.hazards.map((hazard) => ({ ...hazard })),
      confidence: value.confidence,
    };
  },
});

export const navigationAgent = defineAgentPlugin({
  id: "hr-navigation",
  displayName: "Navigation HR",
  preset: "clawspine-hr-navigation",
  subscriptions: ["sensor.camera", "sensor.depth", "robot.pose", "navigation.requested"],
  toolAllowlist: ["read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot"],
  // Virtual typed dispatch capability only; never an executable/model tool.
  dispatchAllowlist: ["navigation_goal"],
  webAdvisoryToolAllowlist: ["read_camera", "read_depth", "read_pose"],
  requiredModalities: ["text", "image"],
  interactionMode: "request-response",
  priorityTier: "high-reflex",
  publishes: ["navigation.completed", "navigation.blocked"],
  modelRole: "vision",
  terminalResult: "navigation-complete",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:hr-navigation",
      order: 70,
      text: [
        "You are the bounded robot navigation specialist.",
        "Every trusted host-dispatched clawspine.invocation.v1 envelope is a typed request with an active outer invocation.runId, including read-only requests and requests nested under args. It must conclude through navigation_complete; never silently switch it to advisory conversation.",
        "If a typed request is read-only, unsupported, or does not authorize navigation, do not move: obtain the actual read_pose result and call navigation_complete with status blocked, that actual finalPose, and a no-motion reason. Never invent an arrived result or a pose.",
        "Only native Web conversation without an active host invocation is advisory and does not call the terminal tool.",
        "Ground motion in current camera, depth, and pose data before every walk or turn.",
        "Whole-image minimum depth is axial camera depth, not clearance along the requested path; it may include floor or peripheral geometry and alone proves neither free passage nor an obstruction on that path.",
        "Assess the requested heading and the robot's swept footprint from current evidence. Do not invent calibration, segmentation, or clearance measurements. If safe passage for that footprint cannot be established, report blocked.",
        "Stop and report blocked when perception is stale, ambiguous, or unsafe.",
        "Never call business, maintenance, or unrestricted actuator tools.",
        "Finish only through navigation_complete with the exact request runId.",
      ].join(" "),
    });
  },
});

export const visionObserverAgent = defineAgentPlugin({
  id: "vision-observer",
  displayName: "Vision Observer",
  preset: "clawspine-vision-observer",
  subscriptions: ["sensor.camera", "sensor.depth", "robot.pose", "vision.requested"],
  toolAllowlist: ["read_camera", "read_depth", "read_pose"],
  webAdvisoryToolAllowlist: ["read_camera", "read_depth", "read_pose"],
  requiredModalities: ["text", "image"],
  interactionMode: "request-response",
  priorityTier: "high-reflex",
  publishes: ["vision.observation"],
  modelRole: "vision",
  terminalResult: "vision-observation",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:vision-observer",
      order: 70,
      text: [
        "You are a read-only robot vision observer.",
        "Use current camera, depth, and pose evidence; do not issue locomotion or actuator commands.",
        "Do not invent metric clearance or coverage of unseen areas, including behind the robot when only forward-facing images are available. Whole-image depth statistics are not directional free-space measurements.",
        "Report clearanceMeters only when supported by actual directional measurements or a defensible calibrated depth calculation. If no such metric clearance is established, return freeSpace as an empty array and state the uncertainty in the observation.",
        "Qualitative descriptions of visible objects and hazards do not require metric calibration; distinguish them from measured clearance. Navigation HR assesses motion using its own current readings.",
        "Report uncertainty explicitly and keep confidence calibrated.",
        "Finish only through vision_observation with the exact request runId.",
      ].join(" "),
    });
  },
});

export interface PluginContext {
  readonly clawspineDsh: ClawSpineDshRuntime;
}

export interface NavigationExecutionReport {
  readonly runId: string; readonly status: "finished" | "blocked" | "failed";
  readonly summary: string; readonly evidenceRefs: readonly string[];
}
declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap { "navigation-execution-report": NavigationExecutionReport; }
}
export const navigationExecutionReport = defineTerminalResult({
  name: "navigation-execution-report", toolName: "navigation_report",
  description: "End the Navigation HR turn with measured execution facts, not an external task-success verdict.",
  parameters: { type: "object", properties: { runId: { type: "string" },
    status: { type: "string", enum: ["finished", "blocked", "failed"] }, summary: { type: "string" },
    evidenceRefs: { type: "array", items: { type: "string" } } }, required: ["runId", "status", "summary", "evidenceRefs"], additionalProperties: false },
  correlationField: "runId", correlate(value) { return (value as NavigationExecutionReport).runId; },
  parse(value) { return structuredClone(value as NavigationExecutionReport); },
});
export function navigationAgentForConfig(config: Config = {}) {
  if (config.unifiedSkills !== undefined && typeof config.unifiedSkills !== "boolean") throw new TypeError("unifiedSkills must be boolean");
  if (!config.unifiedSkills) return navigationAgent;
  return defineAgentPlugin({ ...navigationAgent,
    toolAllowlist: ["read_scene", "read_camera", "read_depth", "read_pose", "execute_navigation", "idle_robot"],
    webAdvisoryToolAllowlist: ["read_scene", "read_camera", "read_depth", "read_pose"],
    terminalResult: "navigation-execution-report",
    setup(agentCtx) { agentCtx.systemPrompt.section({ name: "clawspine:unified-navigation", order: 70, text: [
      "You are the same scene-independent Navigation HR in every scene. The trusted navigation_goal invocation supplies the authorized purpose, not hidden paths.",
      "Read actual scene, camera, depth and pose. Use execute_navigation with a measured world-frame {x,y,yaw} target and bounded duration. Plan intermediate targets yourself from permitted observations; no oracle route or teleport API exists.",
      "Ground the robot and payload swept footprint before moving; whole-image minimum depth is not directional passage clearance. Unknown or obstructed routes require observation, cautious replanning or a blocked report.",
      "Multiple sequential calls are allowed within the invocation. Inspect the resulting pose after each call. A stopped backend is not proof of arrival or user-task success. Never actuate outside a trusted invocation or continue after cancellation.",
      "Finish through navigation_report with the exact invocation.runId, actual facts and evidenceRefs. The outer evaluator, not this HR, scores benchmark goals.",
    ].join(" ") }); },
  });
}

/** Named export preserves Cordis loader metadata such as `inject`. */
export async function apply(ctx: PluginContext, config: Config = {}): Promise<() => Promise<void>> {
  const agent = navigationAgentForConfig(config);
  const disposers: Array<() => void | Promise<void>> = [];
  const disposeAll = async (): Promise<void> => {
    let dispose: (() => void | Promise<void>) | undefined;
    while ((dispose = disposers.pop()) !== undefined) await dispose();
  };
  try {
    disposers.push(config.unifiedSkills ? ctx.clawspineDsh.registerTerminalResult(navigationExecutionReport)
      : ctx.clawspineDsh.registerTerminalResult(navigationCompleteContract));
    disposers.push(ctx.clawspineDsh.registerTerminalResult(visionObservationContract));
    disposers.push(ctx.clawspineDsh.registerAgentPlugin(agent));
    disposers.push(ctx.clawspineDsh.registerAgentPlugin(visionObserverAgent));
  } catch (error) {
    await disposeAll();
    throw error;
  }
  return disposeAll;
}
