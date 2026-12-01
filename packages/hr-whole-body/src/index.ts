import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import { defineAgentPlugin, defineTerminalResult } from "@clawspine/dsh-runtime";

export const name = "clawspine-hr-whole-body";
export const inject = ["clawspineDsh"] as const;
declare module "@clawspine/dsh-runtime" {
  interface ModelRoleMap { "whole-body": { readonly interaction: "conversation" }; }
}
export interface WholeBodyReport {
  readonly runId: string;
  readonly status: "finished" | "blocked" | "failed";
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
}
declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap { "whole-body-report": WholeBodyReport; }
}
export const wholeBodyReport = defineTerminalResult({
  name: "whole-body-report", toolName: "whole_body_complete",
  description: "Finish this whole-body HR turn with actual execution evidence and uncertainty; not a benchmark verdict.",
  parameters: { type: "object", properties: {
    runId: { type: "string" }, status: { type: "string", enum: ["finished", "blocked", "failed"] },
    summary: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
  }, required: ["runId", "status", "summary", "evidenceRefs"], additionalProperties: false },
  correlationField: "runId", correlate: value => (value as WholeBodyReport).runId,
  parse: value => {
    const result = value as WholeBodyReport;
    if (!result.runId.trim() || !result.summary.trim()) throw new Error("WHOLE_BODY_REPORT_EMPTY");
    return structuredClone(result);
  },
});

export const wholeBodyAgent = defineAgentPlugin({
  id: "hr-whole-body", displayName: "Whole Body HR", preset: "clawspine-hr-whole-body",
  subscriptions: ["robot.safety-state"], dispatchAllowlist: ["whole_body_goal"],
  toolAllowlist: ["read_scene", "read_whole_body_state", "read_camera", "read_third_person", "read_depth", "read_pose", "execute_whole_body", "idle_robot"],
  webAdvisoryToolAllowlist: ["read_scene", "read_whole_body_state", "read_camera", "read_third_person", "read_depth", "read_pose"],
  requiredModalities: ["text", "image"], interactionMode: "request-response", priorityTier: "high-reflex",
  publishes: ["whole-body.finished", "whole-body.blocked"], modelRole: "whole-body", terminalResult: "whole-body-report",
  setup(agentCtx) { agentCtx.systemPrompt.section({ name: "clawspine:whole-body", order: 70, text: [
    "You are the native Whole Body HR inside the tested embodied harness. Your model is selected by YAML role binding, not the external coding assistant. No VLA generates your upper-body actions.",
    "A trusted whole_body_goal invocation supplies the authorized ordinary-language intention. Infer an achievable bounded plan from current observations, without hidden task judges or scene-specific goal catalogs.",
    "Before motion read_whole_body_state and actual camera/depth/third-person observations. The state includes measured joint names/positions/velocities, actual asset joint limits and controller timing/velocity bounds. Use named joints and radians, never guessed array order, degrees or unobserved poses.",
    "Call execute_whole_body with one segment {upperJointPositions:{observedJointName:radians},velocity:{frame:'body',vx,vy,wz},durationMs,maxDurationMs?}. Velocity is body-frame m/s (vx forward, vy left) and rad/s yaw. The model decides upper-body joint targets and base velocity; the local reflex interpolates targets while Homie balances and controls legs. The waist and legs are not directly commandable.",
    "Read the currently installed controller's duration range, control tick, speed and slew constraints from read_whole_body_state. Do not assume model-independent numeric bounds: configuration and actual articulation limits are owned by that controller plugin. These engineering bounds are NOT a trained safety model or a guarantee of collision avoidance.",
    "Only name the upper joints you intend to change; omitted joints hold their measured starting positions. Use current measured positions to determine reachable deltas for this segment. For larger motions use successive small segments with new state observations. Never silently assume an out-of-range target was clipped.",
    "Each segment holds chassis/arms/hands together and ends with zero base command plus measured controller stop/Core release. Nonzero velocity does not persist during LLM reasoning. Choose a new segment only from fresh state, and inspect camera feedback after execution. Simultaneous arm-and-base motion belongs in the same segment; never invoke another physical HR concurrently.",
    "The local reflex does not understand object goals, supply grasp trajectories, move object joints or teleport. Do not issue scene edits, VLA fallback or tool calls to host files. Stop on stale evidence, cancellation or safety refusal, and honestly report unsupported contact/precision control.",
    "Use whole_body_complete with exact invocation.runId, actual evidenceRefs and observed facts. Controller stopped/resources released is not object-goal completion. Without a trusted active invocation this native session is read-only advisory; user interjections do not confer physical authority by themselves.",
  ].join(" ") }); },
});

export function apply(ctx: { readonly clawspineDsh: ClawSpineDshRuntime }): () => Promise<void> {
  const disposeContract = ctx.clawspineDsh.registerTerminalResult(wholeBodyReport);
  try {
    const disposeAgent = ctx.clawspineDsh.registerAgentPlugin(wholeBodyAgent);
    return async () => { await disposeAgent(); await disposeContract(); };
  } catch (error) { void disposeContract(); throw error; }
}
