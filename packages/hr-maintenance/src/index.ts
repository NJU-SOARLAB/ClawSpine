import type { JsonValue } from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import { defineAgentPlugin, defineTerminalResult } from "@clawspine/dsh-runtime";

export const name = "clawspine-hr-maintenance";
export const inject = ["clawspineDsh"] as const;

export type HrResultStatus = "completed" | "degraded" | "failed";

export interface HrResult {
  readonly runId: string;
  readonly status: HrResultStatus;
  readonly result: JsonValue;
  readonly reason: string;
}

declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap {
    "hr-result": HrResult;
  }
}

export const hrResultContract = defineTerminalResult({
  name: "hr-result",
  toolName: "hr_result",
  description: "Commit the maintenance/health result for the active HR run.",
  parameters: {
    type: "object",
    properties: {
      runId: { type: "string" },
      status: { type: "string", enum: ["completed", "degraded", "failed"] },
      result: {},
      reason: { type: "string" },
    },
    required: ["runId", "status", "result", "reason"],
    additionalProperties: false,
  },
  correlationField: "runId",
  correlate(parameters) {
    return (parameters as HrResult).runId;
  },
  parse(parameters) {
    const value = parameters as HrResult;
    return {
      runId: value.runId,
      status: value.status,
      result: value.result,
      reason: value.reason,
    };
  },
});

export const maintenanceAgent = defineAgentPlugin({
  id: "hr-maintenance",
  displayName: "Maintenance HR",
  preset: "clawspine-hr-maintenance",
  subscriptions: ["robot.health", "maintenance.requested"],
  toolAllowlist: [
    "read_health_metrics",
    "run_diagnostics",
    "schedule_maintenance",
    "idle_robot",
  ],
  // `run_diagnostics` may be a deployment-defined remote operation. Keep it
  // available to typed HR runs, but do not grant it to generic Web advisory
  // turns unless a future provider-specific Agent spec can prove it is a read.
  webAdvisoryToolAllowlist: ["read_health_metrics"],
  requiredModalities: ["text"],
  interactionMode: "request-response",
  priorityTier: "high-reflex",
  publishes: ["maintenance.assessment", "maintenance.scheduled"],
  modelRole: "maintenance",
  terminalResult: "hr-result",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:hr-maintenance",
      order: 70,
      text: [
        "You are the robot health and maintenance specialist.",
        "Ground every conclusion in current health metrics and diagnostic evidence.",
        "Do not command locomotion or bypass the safety state.",
        "Use idle_robot when continued operation may worsen damage.",
        "Finish only through hr_result with the exact request runId.",
      ].join(" "),
    });
  },
});

export interface PluginContext {
  readonly clawspineDsh: ClawSpineDshRuntime;
}

/** Named export preserves Cordis loader metadata such as `inject`. */
export function apply(ctx: PluginContext): () => Promise<void> {
  const disposeContract = ctx.clawspineDsh.registerTerminalResult(hrResultContract);
  try {
    const disposeAgent = ctx.clawspineDsh.registerAgentPlugin(maintenanceAgent);
    return async () => {
      await disposeAgent();
      await disposeContract();
    };
  } catch (error) {
    void disposeContract();
    throw error;
  }
}
