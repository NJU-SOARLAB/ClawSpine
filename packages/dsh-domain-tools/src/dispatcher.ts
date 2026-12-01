import { randomUUID } from "node:crypto";
import type {
  ExecutionResult,
  JsonObject,
  MissionDomainStore,
  MissionRecord,
  Principal,
  RobotEvent,
} from "@clawspine/core";
import { MissionDomainError } from "@clawspine/core";
import type { DomainDshRuntimePort } from "./tools.js";
import {
  MissionStoreFacade,
  missionRecordJson,
  parseMissionTerminal,
} from "./mission-store.js";

export type DomainRequestKind = "mission" | "maintenance" | "navigation" | "vision";

interface RequestRoute {
  readonly eventType: string;
  readonly pluginId: string;
  readonly entryTool: string;
  readonly successEvent: string;
  readonly failureEvent: string;
}

const ROUTES: Readonly<Record<DomainRequestKind, RequestRoute>> = Object.freeze({
  mission: {
    eventType: "mission.requested",
    pluginId: "mission-agent",
    entryTool: "read_mission_state",
    successEvent: "mission.committed",
    failureEvent: "mission.blocked",
  },
  maintenance: {
    eventType: "maintenance.requested",
    pluginId: "hr-maintenance",
    entryTool: "read_health_metrics",
    successEvent: "maintenance.assessment",
    failureEvent: "maintenance.failed",
  },
  navigation: {
    eventType: "navigation.requested",
    pluginId: "hr-navigation",
    entryTool: "navigation_goal",
    successEvent: "navigation.completed",
    failureEvent: "navigation.blocked",
  },
  vision: {
    eventType: "vision.requested",
    pluginId: "vision-observer",
    entryTool: "read_camera",
    successEvent: "vision.observation",
    failureEvent: "vision.failed",
  },
});

const EVENT_ROUTES = new Map(Object.entries(ROUTES).map(([kind, route]) => [
  route.eventType,
  { kind: kind as DomainRequestKind, route },
]));

export interface DomainAgentRequest {
  readonly kind: DomainRequestKind;
  readonly robotId: string;
  readonly commandId: string;
  readonly runId: string;
  readonly args: JsonObject;
  readonly deadlineMs: number;
  readonly principal: Principal;
  readonly sourceAgentId: string;
  readonly sourceSessionId: string;
  readonly expectedRevision?: number;
}

export interface DomainAgentRequestResult {
  readonly execution: ExecutionResult;
  readonly mission?: MissionRecord;
  /** True when an exact terminal Mission replay was served without a new Agent turn. */
  readonly replayed?: boolean;
}

export interface DomainRequestDispatcherOptions {
  readonly now?: () => number;
}

export class DomainRequestDispatcher {
  readonly #controller = new AbortController();
  readonly #now: () => number;
  #disposed = false;

  constructor(
    readonly runtime: DomainDshRuntimePort,
    readonly missionStore: () => MissionDomainStore | undefined,
    options: DomainRequestDispatcherOptions = {},
  ) {
    this.#now = options.now ?? Date.now;
  }

  handlesEvent(type: string): boolean {
    return EVENT_ROUTES.has(type);
  }

  targetForEvent(type: string): string | undefined {
    return EVENT_ROUTES.get(type)?.route.pluginId;
  }

  async dispatch(request: DomainAgentRequest, signal?: AbortSignal): Promise<DomainAgentRequestResult> {
    if (this.#disposed) throw new Error("ClawSpine domain request dispatcher is disposed");
    const route = ROUTES[request.kind];
    validateRequest(request, this.#now());
    if (this.runtime.supervisor.get(request.robotId, route.pluginId) === undefined) {
      throw new Error(`TARGET_AGENT_UNAVAILABLE: ${route.pluginId}/${request.robotId} is not active`);
    }
    const spec = this.runtime.agentPlugins.require(route.pluginId);
    let missions: MissionStoreFacade | undefined;
    if (request.kind === "mission") {
      const store = this.missionStore();
      if (store === undefined) {
        throw new Error("MISSION_STORE_UNAVAILABLE: mission dispatch requires a durable authority");
      }
      missions = new MissionStoreFacade(store);
      const replayState = {
        runId: request.runId,
        expectedRevision: request.expectedRevision!,
        args: request.args,
      };
      const existing = missions.probeReplay(request.robotId, replayState);
      if (existing === undefined) {
        missions.begin(request.robotId, replayState);
      } else {
        if (request.expectedRevision !== 0 && request.expectedRevision !== existing.revision) {
          throw new MissionDomainError(
            "MISSION_REVISION_CONFLICT",
            `mission replay revision is ${existing.revision}, not expected ${request.expectedRevision}`,
          );
        }
        if (isTerminalMission(existing)) {
          return Object.freeze({
            execution: replayedMissionExecution(request, route.entryTool, existing, this.#now()),
            mission: existing,
            replayed: true,
          });
        }
        // An exact replay of a non-terminal request (for example after a crash)
        // re-enters the Agent turn without manufacturing another store revision.
      }
    }
    const linked = linkSignals(signal, this.#controller.signal);
    let execution: ExecutionResult;
    try {
      execution = await this.runtime.supervisor.dispatch(
        request.robotId,
        route.pluginId,
        {
          commandId: request.commandId,
          runId: request.runId,
          robotId: request.robotId,
          principal: structuredClone(request.principal),
          toolName: route.entryTool,
          args: structuredClone(request.args),
          deadlineMs: request.deadlineMs,
          sourceAgentId: request.sourceAgentId,
          sourceSessionId: request.sourceSessionId,
          priorityTier: spec.priorityTier,
        },
        { signal: linked.signal },
      );
    } catch (error) {
      missions?.fail(
        request.robotId,
        request.runId,
        `mission terminal run failed: ${errorMessage(error)}`,
      );
      throw error;
    } finally {
      linked.dispose();
    }

    if (missions === undefined) return Object.freeze({ execution });
    if (execution.status !== "succeeded") {
      const mission = missions.fail(
        request.robotId,
        request.runId,
        `mission terminal returned ${execution.status}: ${execution.reason}`,
      );
      return Object.freeze({ execution, ...(mission === undefined ? {} : { mission }) });
    }
    try {
      const terminal = parseMissionTerminal(execution.canonicalJson, request.runId);
      const mission = missions.commit(request.robotId, terminal);
      return Object.freeze({ execution, mission });
    } catch (error) {
      missions.fail(
        request.robotId,
        request.runId,
        `invalid mission terminal result: ${errorMessage(error)}`,
      );
      throw error;
    }
  }

  async dispatchRobotEvent(
    robotId: string,
    event: RobotEvent,
    signal?: AbortSignal,
  ): Promise<RobotEvent> {
    const mapped = EVENT_ROUTES.get(event.type);
    if (mapped === undefined) throw new TypeError(`unsupported domain request event ${event.type}`);
    let request: DomainAgentRequest;
    try {
      request = requestFromEvent(robotId, mapped.kind, event);
      const result = await this.dispatch(request, signal);
      const mission = result.mission;
      const succeeded = result.execution.status === "succeeded"
        && (mission === undefined || mission.state === "completed");
      return Object.freeze({
        eventId: `domain-result:${randomUUID()}`,
        runId: request.runId,
        type: succeeded ? mapped.route.successEvent : mapped.route.failureEvent,
        severity: succeeded ? "info" : "error",
        source: { kind: "agent" as const, id: mapped.route.pluginId },
        timestampMs: this.#now(),
        payload: resultPayload(request, result),
      });
    } catch (error) {
      return Object.freeze({
        eventId: `domain-rejection:${randomUUID()}`,
        ...(event.runId === undefined ? {} : { runId: event.runId }),
        type: mapped.route.failureEvent,
        severity: "error",
        source: { kind: "system" as const, id: "clawspine-domain-tools" },
        timestampMs: this.#now(),
        payload: {
          requestType: event.type,
          targetPluginId: mapped.route.pluginId,
          rejected: true,
          reason: errorMessage(error),
        },
      });
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#controller.abort(new Error("ClawSpine domain request dispatcher unloaded"));
  }
}

function validateRequest(request: DomainAgentRequest, now: number): void {
  requiredString(request.robotId, "robotId");
  requiredString(request.commandId, "commandId");
  requiredString(request.runId, "runId");
  requiredString(request.sourceAgentId, "sourceAgentId");
  requiredString(request.sourceSessionId, "sourceSessionId");
  if (!Number.isSafeInteger(request.deadlineMs) || request.deadlineMs <= now) {
    throw new TypeError("deadlineMs must be a future epoch millisecond");
  }
  if (request.kind === "mission"
    && (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision! < 0)) {
    throw new TypeError("mission expectedRevision must be a non-negative safe integer");
  }
}

function requestFromEvent(
  robotId: string,
  kind: DomainRequestKind,
  event: RobotEvent,
): DomainAgentRequest {
  const commandId = requiredString(event.payload.commandId, "event payload commandId");
  const runId = requiredString(event.runId ?? event.payload.runId, "event runId");
  const deadlineMs = safeInteger(event.payload.deadlineMs, "event payload deadlineMs", 1);
  const args = event.payload.args === undefined ? {} : jsonObject(event.payload.args, "event payload args");
  const expectedRevision = kind === "mission"
    ? safeInteger(event.payload.expectedRevision, "event payload expectedRevision", 0)
    : undefined;
  return {
    kind,
    robotId,
    commandId,
    runId,
    args,
    deadlineMs,
    principal: {
      id: event.source.id,
      kind: event.source.kind === "agent" ? "agent" : "service",
      roles: ["clawspine:event-source"],
    },
    sourceAgentId: event.source.id,
    sourceSessionId: `clawspine:event:${event.eventId}`,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

function resultPayload(request: DomainAgentRequest, result: DomainAgentRequestResult): JsonObject {
  const execution = result.execution;
  return execution.status === "succeeded"
    ? {
        commandId: request.commandId,
        targetPluginId: ROUTES[request.kind].pluginId,
        status: execution.status,
        canonical: structuredClone(execution.canonicalJson),
        ...(result.replayed === true ? { replayed: true } : {}),
        ...(result.mission === undefined ? {} : { mission: missionRecordJson(result.mission) }),
      }
    : {
        commandId: request.commandId,
        targetPluginId: ROUTES[request.kind].pluginId,
        status: execution.status,
        errorCode: execution.errorCode,
        reason: execution.reason,
        ...(result.mission === undefined ? {} : { mission: missionRecordJson(result.mission) }),
      };
}

function isTerminalMission(record: MissionRecord): boolean {
  return record.state === "completed" || record.state === "blocked" || record.state === "failed";
}

function replayedMissionExecution(
  request: DomainAgentRequest,
  toolName: string,
  mission: MissionRecord,
  now: number,
): ExecutionResult {
  return {
    status: "succeeded",
    canonicalJson: {
      missionRunId: mission.missionRunId,
      state: mission.state,
      summary: mission.summary,
    },
    commandId: request.commandId,
    runId: request.runId,
    robotId: request.robotId,
    toolName,
    mediaRefs: [],
    startedAtMs: now,
    completedAtMs: now,
    durationMs: 0,
    finalResources: [],
  };
}

function jsonObject(input: unknown, label: string): JsonObject {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError(`${label} must be a JSON object`);
  }
  return structuredClone(input) as JsonObject;
}

function requiredString(input: unknown, label: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return input;
}

function safeInteger(input: unknown, label: string, minimum: number): number {
  if (!Number.isSafeInteger(input) || (input as number) < minimum) {
    throw new TypeError(`${label} must be a safe integer >= ${minimum}`);
  }
  return input as number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function linkSignals(
  optional: AbortSignal | undefined,
  owned: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  if (optional === undefined) return { signal: owned, dispose: () => undefined };
  const controller = new AbortController();
  const abortOptional = () => controller.abort(optional.reason);
  const abortOwned = () => controller.abort(owned.reason);
  if (optional.aborted) abortOptional();
  else optional.addEventListener("abort", abortOptional, { once: true });
  if (!controller.signal.aborted) {
    if (owned.aborted) abortOwned();
    else owned.addEventListener("abort", abortOwned, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      optional.removeEventListener("abort", abortOptional);
      owned.removeEventListener("abort", abortOwned);
    },
  };
}
