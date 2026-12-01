import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import {
  defineAgentPlugin,
  defineTerminalResult,
} from "@clawspine/dsh-runtime";

export const name = "clawspine-hr-safeguard";
export const inject = ["clawspineDsh"] as const;

export type SafetyVerdictKind = "allow" | "block" | "emergency";
export type SafetyRisk = "low" | "medium" | "high" | "critical";

export interface SafetyVerdict {
  readonly auditId: string;
  readonly verdict: SafetyVerdictKind;
  readonly reason: string;
  readonly risk: SafetyRisk;
}

declare module "@clawspine/dsh-runtime/terminal-results" {
  interface TerminalResultMap {
    "safety-verdict": SafetyVerdict;
  }
}

export const safetyVerdictContract = defineTerminalResult({
  name: "safety-verdict",
  toolName: "safety_verdict",
  description: "Commit the fail-closed safety verdict for the active audit.",
  parameters: {
    type: "object",
    properties: {
      auditId: { type: "string", description: "Exact runId of the active safety audit." },
      verdict: { type: "string", enum: ["allow", "block", "emergency"] },
      reason: { type: "string", description: "Concise reason, at most 12 words." },
      risk: { type: "string", enum: ["low", "medium", "high", "critical"] },
    },
    required: ["auditId", "verdict", "reason", "risk"],
    additionalProperties: false,
  },
  correlationField: "auditId",
  correlate(parameters) {
    return (parameters as SafetyVerdict).auditId;
  },
  parse(parameters) {
    const value = parameters as SafetyVerdict;
    return {
      auditId: value.auditId,
      verdict: value.verdict,
      reason: value.reason,
      risk: value.risk,
    };
  },
});

export const safeguardAgent = defineAgentPlugin({
  id: "hr-safeguard",
  displayName: "Safeguard HR",
  preset: "clawspine-hr-safeguard",
  subscriptions: [
    "sensor.safety",
    "robot.safety-state",
    "intent_event.*",
    "fall",
    "fallen",
    "fall_detected",
    "estop",
    "emergency-stop",
    "emergency_stop",
    "hardware-fault",
    "hardware_fault",
    "hardware_failure",
    "critical hardware failure",
  ],
  toolAllowlist: [],
  // Virtual dispatch capability only. It is not a model-visible tool.
  dispatchAllowlist: ["safety_review"],
  webAdvisoryToolAllowlist: [],
  requiredModalities: ["text"],
  interactionMode: "request-response",
  priorityTier: "safety",
  publishes: ["safety.verdict", "safety.emergency-stop-requested"],
  modelRole: "fast-safety",
  terminalResult: "safety-verdict",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:hr-safeguard",
      order: 70,
      text: [
        "You are the asynchronous robot risk reviewer for one host-dispatched audit, not the deterministic safety kernel.",
        "Use only host-provided sensorEvidence. Never infer missing readings as safe.",
        "For every typed audit (health_probe, actuation, and Mission safety_review), your first and only output must be exactly one safety_verdict tool call: emit no prose or reasoning text and call no other tool.",
        "Treat the latest active invocation's compact host-provided sensorEvidence as authoritative and keep reason within 12 words.",
        "If readings are stale, contradictory, or incomplete, block the action.",
        "Use the emergency verdict only for an immediate critical hazard.",
        "Finish only through safety_verdict. Copy the latest active invocation.runId exactly into auditId; never reuse an earlier auditId or the nested proposedInvocation.runId.",
      ].join(" "),
    });
  },
});

export interface PluginContext {
  readonly clawspineDsh: ClawSpineDshRuntime;
}

/** Named export preserves Cordis loader metadata such as `inject`. */
export function apply(ctx: PluginContext): () => Promise<void> {
  const disposeContract = ctx.clawspineDsh.registerTerminalResult(safetyVerdictContract);
  try {
    const disposeAgent = ctx.clawspineDsh.registerAgentPlugin(safeguardAgent);
    return async () => {
      await disposeAgent();
      await disposeContract();
    };
  } catch (error) {
    void disposeContract();
    throw error;
  }
}
