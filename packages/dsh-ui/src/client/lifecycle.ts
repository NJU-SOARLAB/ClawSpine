import {
  isTerminalResultPresentationMeta,
} from "@clawspine/dsh-runtime/terminal-presentation";
import type { JsonObject } from "@clawspine/core";
import type {
  ConversationMatch,
  ConversationNodeContext,
  ConversationNodeDefinition,
  SessionEvent,
} from "@clawspine/dsh-runtime/compat/ui-client";
import type {
  ClawSpineLifecycleData,
  ClawSpineLifecycleDomain,
} from "../types.js";

interface LifecycleContract {
  readonly domain: ClawSpineLifecycleDomain;
  readonly kind: string;
  readonly label: string;
  readonly toolName: string;
  readonly terminalResult: string;
  readonly correlationField: string;
  readonly outcomeField?: string;
  readonly successOutcomes?: readonly string[];
}

const CONTRACTS: readonly LifecycleContract[] = Object.freeze([
  Object.freeze({
    domain: "safety",
    kind: "clawspine.safety-lifecycle",
    label: "Safety verdict",
    toolName: "safety_verdict",
    terminalResult: "safety-verdict",
    correlationField: "auditId",
    outcomeField: "verdict",
    successOutcomes: ["allow"],
  }),
  Object.freeze({
    domain: "navigation",
    kind: "clawspine.navigation-lifecycle",
    label: "Navigation",
    toolName: "navigation_complete",
    terminalResult: "navigation-complete",
    correlationField: "runId",
    outcomeField: "status",
    successOutcomes: ["arrived"],
  }),
  Object.freeze({
    domain: "maintenance",
    kind: "clawspine.maintenance-lifecycle",
    label: "Maintenance",
    toolName: "hr_result",
    terminalResult: "hr-result",
    correlationField: "runId",
    outcomeField: "status",
    successOutcomes: ["completed"],
  }),
  Object.freeze({
    domain: "vision",
    kind: "clawspine.vision-lifecycle",
    label: "Vision observation",
    toolName: "vision_observation",
    terminalResult: "vision-observation",
    correlationField: "runId",
  }),
  Object.freeze({
    domain: "mission",
    kind: "clawspine.mission-lifecycle",
    label: "Mission",
    toolName: "mission_commit",
    terminalResult: "mission-commit",
    correlationField: "missionRunId",
    outcomeField: "state",
    successOutcomes: ["completed"],
  }),
  Object.freeze({
    domain: "manipulation",
    kind: "clawspine.manipulation-lifecycle",
    label: "Mobile manipulation",
    toolName: "manipulation_complete",
    terminalResult: "manipulation-complete",
    correlationField: "runId",
    outcomeField: "status",
    successOutcomes: ["completed"],
  }),
]);

function record(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function argumentsOf(event: ConversationMatch["event"]): JsonObject | undefined {
  if (event.type === "tool/call") {
    try {
      return record(JSON.parse(event.data.arguments));
    } catch {
      return undefined;
    }
  }
  if (event.type === "tool/ptc-dispatch-start" || event.type === "tool/ptc-dispatch") {
    return record(event.data.arguments);
  }
  if (event.type === "tool/result" && isTerminalResultPresentationMeta(event.data.meta)) {
    return record(event.data.meta.parameters);
  }
  return undefined;
}

function correlationOf(contract: LifecycleContract, parameters: JsonObject | undefined): string | undefined {
  const value = parameters?.[contract.correlationField];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function eventCallId(event: ConversationMatch["event"]): string | undefined {
  if (event.type === "tool/call") return event.data.callId;
  if (event.type === "tool/result") return event.data.message.source.callId;
  if (event.type === "tool/ptc-dispatch-start" || event.type === "tool/ptc-dispatch") {
    return event.data.subCallId;
  }
  return undefined;
}

function failureReason(event: ConversationMatch["event"]): string | undefined {
  if (event.type === "tool/ptc-dispatch" && event.data.isError) {
    const textBlock = event.data.content.find((block) => block.type === "text");
    return textBlock?.type === "text" ? textBlock.text : "Tool execution failed";
  }
  if (event.type === "tool/result" && event.data.error !== undefined) {
    return `${event.data.error.name}: ${event.data.error.code}`;
  }
  return undefined;
}

function startState(contract: LifecycleContract, match: ConversationMatch): ClawSpineLifecycleData {
  const parameters = argumentsOf(match.event);
  const callId = eventCallId(match.event) ?? match.event.seq.toString(10);
  const correlationId = correlationOf(contract, parameters);
  return Object.freeze({
    domain: contract.domain,
    label: contract.label,
    toolName: contract.toolName,
    callId,
    ...(correlationId === undefined ? {} : { correlationId }),
    phase: "running",
    startedAtMs: match.event.time,
    ...(parameters === undefined ? {} : { parameters }),
  });
}

function updateState(
  contract: LifecycleContract,
  state: ClawSpineLifecycleData,
  match: ConversationMatch,
): ClawSpineLifecycleData {
  const transportFailed = match.event.type === "tool/ptc-dispatch"
    ? match.event.data.isError
    : match.event.type === "tool/result" && match.event.data.error !== undefined;
  const parameters = argumentsOf(match.event);
  const rawOutcome = contract.outcomeField === undefined
    ? undefined
    : parameters?.[contract.outcomeField];
  const outcome = typeof rawOutcome === "string" ? rawOutcome : undefined;
  const domainFailed = outcome !== undefined
    && contract.successOutcomes !== undefined
    && !contract.successOutcomes.includes(outcome);
  const parameterReason = parameters?.reason;
  const reason = failureReason(match.event)
    ?? (domainFailed && typeof parameterReason === "string" ? parameterReason : undefined);
  return Object.freeze({
    ...state,
    phase: transportFailed || domainFailed ? "failed" : "succeeded",
    completedAtMs: match.event.time,
    ...(outcome === undefined ? {} : { outcome }),
    ...(parameters === undefined ? {} : { parameters }),
    ...(reason === undefined ? {} : { reason }),
  });
}

export function createLifecycleDefinition(
  contract: LifecycleContract,
): ConversationNodeDefinition<ClawSpineLifecycleData> {
  return Object.freeze({
    kind: contract.kind,
    target: "chat",
    match(event: ConversationMatch["event"]) {
      if (event.type === "tool/call" && event.data.name === contract.toolName) {
        return { id: event.data.callId, role: "start" as const };
      }
      if (event.type === "tool/result"
        && isTerminalResultPresentationMeta(event.data.meta)
        && event.data.meta.terminalResult === contract.terminalResult
        && event.data.meta.toolName === contract.toolName) {
        return { id: event.data.message.source.callId, role: "update" as const };
      }
      // Managed ClawSpine Agents deliberately disable nested Code Mode tools.
      // Even in imported legacy history, a successful child dispatch is not a
      // terminal outcome until its root transport succeeds. Leave those rows
      // to DSH's native Trajectory instead of rendering a false success card.
      return null;
    },
    start(
      _context: ConversationNodeContext<ClawSpineLifecycleData>,
      match: ConversationMatch,
    ) {
      return startState(contract, match);
    },
    update(
      context: ConversationNodeContext<ClawSpineLifecycleData> & { readonly state: ClawSpineLifecycleData },
      match: ConversationMatch,
    ) {
      return updateState(contract, context.state, match);
    },
    buildViewNode(context: ConversationNodeContext<ClawSpineLifecycleData>) {
      if (context.state === undefined || context.start === undefined) return null;
      return {
        key: context.key,
        kind: "clawspine-lifecycle",
        id: context.id,
        target: "chat",
        anchorSeq: context.start.event.seq,
        location: context.start.location,
        visibility: "visible",
        data: context.state,
      };
    },
  });
}

export const CLAWSPINE_LIFECYCLE_DEFINITIONS = Object.freeze(
  CONTRACTS.map(createLifecycleDefinition),
);
