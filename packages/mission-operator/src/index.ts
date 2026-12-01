import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue, MissionRecord } from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import {
  defineAgentPlugin,
  type ActiveAgentView,
  type ClawSpineDomainToolsPort,
  type ClawSpineMissionSubmissionResult,
} from "@clawspine/dsh-runtime";
import {
  Schema,
  type ContentBlock,
  type ToolDefinition,
  type ToolExecution,
  type ToolExecutionToken,
  type ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { missionSubmissionArgs, missionSubmissionValidationReason } from "./submission-validation.js";

export const name = "clawspine-mission-operator";
export const inject = ["clawspineDsh", "clawspineDomainTools", "tools"] as const;

const PLUGIN_ID = "mission-operator";
const TOOL_NAME = "submit_mission";

export interface Config {
  /** Server-owned wall-clock budget; never selected by the model or browser payload. */
  maxMissionDurationMs?: number;
}

export const Config: Schema<Config> = Schema.object({
  maxMissionDurationMs: Schema.number().min(1_000).max(1_800_000).step(1).default(300_000),
}) as Schema<Config>;

export const missionOperatorAgent = defineAgentPlugin({
  id: PLUGIN_ID,
  displayName: "Mission Operator",
  preset: "clawspine-mission-operator",
  subscriptions: [],
  toolAllowlist: [TOOL_NAME],
  requiredModalities: ["text"],
  interactionMode: "event-driven",
  priorityTier: "operator",
  publishes: ["mission.requested"],
  modelRole: "reasoning",
  webInteraction: "operator",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:mission-operator",
      order: 70,
      text: [
        "You are the narrow Web command ingress for ClawSpine missions.",
        "Call submit_mission exactly once only when the operator explicitly asks to start or execute one mission.",
        "If the host returns MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA, no Mission was created: you may correct only those argument-format errors for this same user objective, then make one valid submission. No retry is permitted after any valid submission, domain failure, rejection, cancellation or physical outcome.",
        "A direct imperative such as 'move the box into the bin' or '请把箱子搬进蓝筐' is an explicit request to execute. It does not need the literal word mission or a second confirmation.",
        "One mission may contain observation, planning, approach, grasp, transport, release, and stop as phases of one objective. Preserve those phases together in one submission; they are not separate missions.",
        "The Mission Agent and its HRs perform scene inspection and execution. Your lack of sensor tools is not a reason to ask the user to inspect the scene, split the request, or reconfirm a clear task.",
        "For questions, status discussion, or ambiguous goals, answer or ask for clarification without calling tools.",
        "The only arguments are objective and optional context. Never submit a run ID, command ID, robot identity, Session, principal, credentials, deadline, or physical command; the host derives all authority fields.",
        "You have no actuator, sensor, MissionStore mutation, or HR proxy tools.",
        "After submit_mission returns, report its missionRunId and structured outcome without claiming more than it proves.",
        "Missing or aborted receipts, null episode IDs and false verification fields do not prove that no physical motion occurred. Report execution as unknown unless trusted backend evidence explicitly proves no admission; do not invent a failure cause from missing evidence.",
        "Report this mission only. Do not add cross-task success counts, failure patterns or historical causal summaries unless an authoritative aggregate result is actually provided.",
        "Give that result in this same native turn, then finish the turn normally. Do not defer the report until another user message and do not submit a second mission in order to explain the first result.",
        "A later clear user imperative is a new authorization for one fresh mission, even after a prior completed, blocked, or failed mission. It is not an automatic retry of the old run. Submit the new objective once so the Mission Agent and Safeguard can assess current evidence; never reuse the old missionRunId or answer only with the old outcome.",
        "Reply in the user's language. Never replace a requested object or destination with a supported but different one.",
        "Judge success from the returned mission.state or outcome.state, not the transport-level status=succeeded. Report blocked, failed or cancelled outcomes as such.",
      ].join(" "),
    });
  },
});

export interface PluginContext {
  readonly clawspineDsh: ClawSpineDshRuntime;
  readonly clawspineDomainTools: ClawSpineDomainToolsPort;
  readonly tools: {
    register(definition: ToolDefinition): () => void;
    guard(
      guard: (execution: Readonly<ToolExecution>) => string | undefined,
    ): () => void;
  };
  on(
    name: "tools/result",
    listener: (execution: Readonly<ToolExecution>) => void,
  ): () => void;
}

interface ToolFactoryOptions {
  readonly maxMissionDurationMs: number;
  readonly now?: () => number;
  /** Test seam for the host UUID source; never exposed in Cordis or tool config. */
  readonly newUuid?: () => string;
  readonly turnGate?: MissionSubmissionTurnGate;
}

interface MissionSubmissionOutput {
  readonly commandId: string;
  readonly missionRunId: string;
  readonly status: "succeeded" | "rejected" | "aborted" | "failed";
  readonly outcome: JsonValue;
  readonly mission: JsonObject | null;
  readonly replayed: boolean;
}

export function createSubmitMissionTool(
  ctx: PluginContext,
  options: ToolFactoryOptions,
): ToolDefinition {
  const submitMission = ctx.clawspineDomainTools.submitMission;
  if (typeof submitMission !== "function") {
    throw new Error(
      "MISSION_INGRESS_UNAVAILABLE: clawspineDomainTools does not provide durable submitMission",
    );
  }
  const now = options.now ?? Date.now;
  const newUuid = options.newUuid ?? randomUUID;
  const turnGate = options.turnGate ?? new MissionSubmissionTurnGate();
  return {
    name: TOOL_NAME,
    description: "Submit one operator-approved objective as a durable typed Mission Agent run.",
    parameters: {
      type: "object",
      properties: {
        objective: { type: "string", minLength: 1, maxLength: 4096 },
        context: { type: "object", additionalProperties: true },
      },
      required: ["objective"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          commandId: { type: "string" },
          missionRunId: { type: "string" },
          status: { type: "string", enum: ["succeeded", "rejected", "aborted", "failed"] },
          outcome: {},
          mission: { oneOf: [{ type: "object" }, { type: "null" }] },
          replayed: { type: "boolean" },
        },
        required: ["commandId", "missionRunId", "status", "outcome", "mission", "replayed"],
        additionalProperties: false,
      },
      render: (_args, value) => render(value),
    },
    timeoutMs: options.maxMissionDurationMs,
    isConcurrencySafe: () => false,
    execute: async (input, exec) => {
      const claimed = turnGate.alreadyClaimedReason(exec);
      if (claimed !== undefined) throw new Error(claimed);
      const args = missionSubmissionArgs(input);
      const caller = requireOperatorCaller(ctx.clawspineDsh, exec);
      exec.signal.throwIfAborted();
      turnGate.require(exec);
      const missionRunId = hostUuid(newUuid, "mission run ID");
      const commandId = hostUuid(newUuid, "mission command ID");
      const startedAtMs = now();
      if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
        throw new Error("MISSION_CLOCK_INVALID: host clock must be a non-negative epoch millisecond");
      }
      const deadlineMs = startedAtMs + options.maxMissionDurationMs;
      if (!Number.isSafeInteger(deadlineMs)) {
        throw new Error("MISSION_DEADLINE_INVALID: configured mission duration overflows epoch time");
      }
      const result = await submitMission.call(ctx.clawspineDomainTools, {
        robotId: caller.robotId,
        commandId,
        runId: missionRunId,
        args: {
          objective: args.objective,
          ...(args.context === undefined ? {} : { context: structuredClone(args.context) }),
        },
        deadlineMs,
        principal: {
          id: `dsh:${PLUGIN_ID}:${caller.robotId}`,
          kind: "agent",
          roles: ["clawspine:agent", "clawspine:operator-ingress", `plugin:${PLUGIN_ID}`],
          attributes: { sessionId: String(caller.sessionId) },
        },
        sourceAgentId: PLUGIN_ID,
        sourceSessionId: String(caller.sessionId),
        expectedRevision: 0,
      }, exec.signal);
      exec.signal.throwIfAborted();
      if (result.replayed === true) {
        throw new Error(
          "MISSION_RUN_ID_COLLISION: a fresh host UUID unexpectedly matched an existing Mission",
        );
      }
      const output = projectResult(commandId, missionRunId, result);
      // The native loop must consume this tool result and produce the actual
      // model's user-facing outcome in the SAME turn. Forcing concludeTurn
      // here strands that response until the next independent user request.
      // The original-turn signal claim still prevents another submission.
      return output;
    },
  };
}

/** Named export preserves Cordis loader metadata such as `inject`. */
export function apply(ctx: PluginContext, input: Config = {}): () => Promise<void> {
  const maxMissionDurationMs = input.maxMissionDurationMs ?? 300_000;
  if (!Number.isSafeInteger(maxMissionDurationMs)
    || maxMissionDurationMs < 1_000
    || maxMissionDurationMs > 1_800_000) {
    throw new RangeError("maxMissionDurationMs must be a safe integer between 1000 and 1800000");
  }
  const turnGate = new MissionSubmissionTurnGate();
  const tool = createSubmitMissionTool(ctx, { maxMissionDurationMs, turnGate });
  let disposeResult: (() => void) | undefined;
  let disposeGuard: (() => void) | undefined;
  let disposeTool: (() => void) | undefined;
  try {
    disposeResult = ctx.on("tools/result", (execution) => {
      if (execution.name === TOOL_NAME) turnGate.release(execution.token);
    });
    disposeGuard = ctx.tools.guard((execution) => {
      if (execution.name !== TOOL_NAME) return undefined;
      // DSH calls guards with immutable materialized arguments and the original
      // turn signal. Schema failures cannot consume the one Mission allowance;
      // every valid attempt still claims BEFORE wrappers or host UUID creation.
      const claimed = turnGate.alreadyClaimedReason(execution);
      if (claimed !== undefined) return claimed;
      const invalid = missionSubmissionValidationReason(execution.arguments);
      if (invalid !== undefined) return invalid;
      return turnGate.claim(execution);
    });
    disposeTool = ctx.tools.register(tool);
    const disposeAgent = ctx.clawspineDsh.registerAgentPlugin(missionOperatorAgent);
    return async () => {
      await disposeAgent();
      disposeTool?.();
      disposeGuard?.();
      disposeResult?.();
    };
  } catch (error) {
    disposeTool?.();
    disposeGuard?.();
    disposeResult?.();
    throw error;
  }
}

class MissionSubmissionTurnGate {
  readonly #signalClaims = new WeakMap<AbortSignal, MissionTurnClaim>();
  readonly #tokenClaims = new Map<ToolExecutionToken, MissionTurnClaim>();

  alreadyClaimedReason(execution: Pick<ToolExecution, "signal" | "token">): string | undefined {
    const signalClaim = this.#signalClaims.get(execution.signal);
    if (signalClaim !== undefined && signalClaim.token !== execution.token) {
      return duplicateSubmissionReason();
    }
    const tokenClaim = this.#tokenClaims.get(execution.token);
    // Result cleanup removes the active token, not the turn's spent allowance.
    // Reusing that exact token with its original (or fused body) signal must
    // not mint another claim, even if a wrapper denied before body entry.
    if (signalClaim !== undefined && tokenClaim === undefined) {
      return duplicateSubmissionReason();
    }
    if (tokenClaim !== undefined && signalClaim !== undefined && tokenClaim !== signalClaim) {
      return duplicateSubmissionReason();
    }
    return undefined;
  }

  claim(execution: Pick<ToolExecution, "signal" | "token">): string | undefined {
    const claimed = this.alreadyClaimedReason(execution);
    if (claimed !== undefined) return claimed;
    const signalClaim = this.#signalClaims.get(execution.signal);
    const tokenClaim = this.#tokenClaims.get(execution.token);
    if (tokenClaim === undefined) {
      const created: MissionTurnClaim = { token: execution.token, bodyEntered: false };
      this.#tokenClaims.set(execution.token, created);
      this.#signalClaims.set(execution.signal, created);
      return undefined;
    }
    if (signalClaim === undefined) this.#signalClaims.set(execution.signal, tokenClaim);
    return undefined;
  }

  require(execution: Pick<ToolRunContext, "signal" | "token">): void {
    const reason = this.claim(execution);
    if (reason !== undefined) throw new Error(reason);
    const claim = this.#tokenClaims.get(execution.token)!;
    if (claim.bodyEntered) throw new Error(duplicateSubmissionReason());
    claim.bodyEntered = true;
  }

  release(token: ToolExecutionToken): void {
    this.#tokenClaims.delete(token);
  }
}

interface MissionTurnClaim {
  readonly token: ToolExecutionToken;
  bodyEntered: boolean;
}

function duplicateSubmissionReason(): string {
  return "MISSION_SUBMISSION_ALREADY_CLAIMED: submit_mission is limited to one call per native Web turn";
}

function requireOperatorCaller(runtime: ClawSpineDshRuntime, exec: ToolRunContext): ActiveAgentView {
  const sessionId = exec.agent?.id;
  if (sessionId === undefined) {
    throw new Error("AGENT_SCOPE_REQUIRED: submit_mission requires an Agent-scoped execution");
  }
  const caller = runtime.supervisor.list().find(
    (candidate) => String(candidate.sessionId) === String(sessionId),
  );
  if (caller === undefined || caller.pluginId !== PLUGIN_ID) {
    throw new Error("MISSION_OPERATOR_SCOPE_REQUIRED: submit_mission is bound to mission-operator");
  }
  return caller;
}

function projectResult(
  commandId: string,
  missionRunId: string,
  result: ClawSpineMissionSubmissionResult,
): MissionSubmissionOutput {
  const execution = result.execution;
  const outcome: JsonValue = execution.status === "succeeded"
    ? structuredClone(execution.canonicalJson)
    : { errorCode: execution.errorCode, reason: execution.reason };
  return Object.freeze({
    commandId,
    missionRunId,
    status: execution.status,
    outcome,
    mission: result.mission === undefined ? null : missionJson(result.mission),
    replayed: result.replayed === true,
  });
}

function missionJson(record: MissionRecord): JsonObject {
  return {
    robotId: record.robotId,
    missionRunId: record.missionRunId,
    state: record.state,
    summary: record.summary,
    payload: structuredClone(record.payload),
    revision: record.revision,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(record.terminalAtMs === undefined ? {} : { terminalAtMs: record.terminalAtMs }),
  };
}

function render(value: unknown): ContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value) }];
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function hostUuid(source: () => string, label: string): string {
  const value = source();
  if (!UUID_V4.test(value)) {
    throw new Error(`MISSION_UUID_INVALID: host ${label} source did not return an RFC 4122 UUIDv4`);
  }
  return value;
}
