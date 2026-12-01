import type {
  Invocation,
  JsonObject,
  Principal,
  PriorityTier,
  ResourceName,
  SafetyDecision,
  ToolDescriptor,
  ToolExecutionGuard,
} from "@clawspine/core";

export type SafetyIntentKernelStatus = "unimplemented" | "ready";
export type SafetyIntentTargetKind = "low-reflex" | "controller-command";

/** One bounded execution intent, never an individual control-loop sample. */
export interface SafetyExecutionIntent {
  readonly intentId: string;
  readonly runId: string;
  readonly robotId: string;
  readonly principal: Principal;
  readonly sourceAgentId: string;
  readonly sourceSessionId: string;
  readonly targetKind: SafetyIntentTargetKind;
  readonly toolName: string;
  readonly args: JsonObject;
  readonly exclusiveResources: readonly ResourceName[];
  readonly deadlineMs: number;
  readonly priorityTier: PriorityTier;
}

/**
 * Future small local model for executable intent admission.
 *
 * Examples are `walk_to({x: 5, y: 0})`, `turn_to(...)`, or a direct bounded
 * controller command envelope. The kernel is called once before that intent
 * acquires resources. It is explicitly not called for each Twist/JointState
 * sample emitted by a Low Reflex closed loop.
 */
export interface SafetyIntentKernelPort {
  readonly status: SafetyIntentKernelStatus;
  evaluate(intent: SafetyExecutionIntent): Promise<SafetyDecision>;
}

/** Explicit empty placeholder; it performs no inference and makes no safety claim. */
export class UnimplementedSafetyIntentKernel implements SafetyIntentKernelPort {
  readonly status = "unimplemented" as const;

  async evaluate(_intent: SafetyExecutionIntent): Promise<SafetyDecision> {
    return { allowed: true };
  }
}

export interface SafetyIntentKernelTransitionPort {
  failStop(reason: string): Promise<void>;
}

export class SafetyIntentKernelGuard implements ToolExecutionGuard {
  readonly name = "g1-local-safety-intent-kernel";

  constructor(
    readonly kernel: SafetyIntentKernelPort,
    readonly transitions: SafetyIntentKernelTransitionPort,
  ) {}

  async evaluate(invocation: Invocation, tool: ToolDescriptor): Promise<SafetyDecision> {
    if (tool.classification !== "actuate") return { allowed: true };
    try {
      return await this.kernel.evaluate(toSafetyExecutionIntent(invocation, tool));
    } catch (error) {
      const reason = `Local Safety Intent Kernel failed closed: ${errorMessage(error)}`;
      await this.transitions.failStop(reason);
      return { allowed: false, reason };
    }
  }
}

export function toSafetyExecutionIntent(
  invocation: Invocation,
  tool: ToolDescriptor,
): SafetyExecutionIntent {
  return Object.freeze({
    intentId: invocation.commandId,
    runId: invocation.runId,
    robotId: invocation.robotId,
    principal: Object.freeze({
      ...invocation.principal,
      roles: Object.freeze([...invocation.principal.roles]),
    }),
    sourceAgentId: invocation.sourceAgentId,
    sourceSessionId: invocation.sourceSessionId,
    targetKind: tool.name === "walk_to" || tool.name === "turn_to"
      ? "low-reflex"
      : "controller-command",
    toolName: tool.name,
    args: structuredClone(invocation.args),
    exclusiveResources: Object.freeze([...tool.exclusiveResources]),
    deadlineMs: invocation.deadlineMs,
    priorityTier: invocation.priorityTier,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
