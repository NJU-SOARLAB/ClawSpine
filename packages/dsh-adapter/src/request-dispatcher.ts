import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue } from "@clawspine/adapter-protocol";
import type { ExecutionResult, Principal, RobotEvent } from "@clawspine/core";
import type { ClawSpineAgentsService } from "./agents.js";
import {
  MissionStoreFacade,
  missionRecordJson,
  parseMissionTerminal,
} from "./mission-store.js";
import type { RuntimeConnection } from "./runtime.js";

interface RequestRoute {
  readonly pluginId: string;
  readonly entryTool: string;
  readonly successEvent: string;
  readonly failureEvent: string;
}

const REQUEST_ROUTES: Readonly<Record<string, RequestRoute>> = Object.freeze({
  "mission.requested": {
    pluginId: "mission-agent",
    entryTool: "read_mission_state",
    successEvent: "mission.committed",
    failureEvent: "mission.blocked",
  },
  "maintenance.requested": {
    pluginId: "hr-maintenance",
    entryTool: "read_health_metrics",
    successEvent: "maintenance.assessment",
    failureEvent: "maintenance.failed",
  },
  "navigation.requested": {
    pluginId: "hr-navigation",
    entryTool: "navigation_goal",
    successEvent: "navigation.completed",
    failureEvent: "navigation.blocked",
  },
});

export interface ParsedAgentRequest {
  readonly commandId: string;
  readonly runId: string;
  readonly deadlineMs: number;
  readonly args: JsonObject;
  readonly expectedRevision?: number;
}

/** Converts typed domain requests into real terminal Agent runs. */
export class AgentRequestDispatcher {
  constructor(
    private readonly agents: ClawSpineAgentsService,
    private readonly missions?: MissionStoreFacade,
  ) {}

  handles(type: string): boolean {
    return REQUEST_ROUTES[type] !== undefined;
  }

  rejection(connection: RuntimeConnection, event: RobotEvent, error: unknown): RobotEvent {
    const route = REQUEST_ROUTES[event.type];
    return {
      eventId: `agent-rejection:${randomUUID()}`,
      ...(event.runId === undefined ? {} : { runId: event.runId }),
      type: route?.failureEvent ?? `${event.type}.rejected`,
      severity: "error",
      source: { kind: "system", id: "clawspine-request-dispatcher" },
      timestampMs: Date.now(),
      payload: {
        targetPluginId: route?.pluginId ?? connection.pluginId,
        requestType: event.type,
        rejected: true,
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }

  async dispatch(connection: RuntimeConnection, event: RobotEvent): Promise<RobotEvent> {
    const route = REQUEST_ROUTES[event.type];
    if (route === undefined) throw new TypeError(`unsupported Agent request event ${event.type}`);
    if (connection.pluginId !== route.pluginId) {
      throw new TypeError(`${event.type} must be consumed only by ${route.pluginId}`);
    }
    const request = parseAgentRequest(event, route);
    if (this.agents.get(connection.robotId, route.pluginId) === undefined) {
      throw new Error(`target Agent ${route.pluginId}/${connection.robotId} is unavailable`);
    }
    const isMission = event.type === "mission.requested";
    if (isMission && this.missions === undefined) {
      throw new Error("MISSION_STORE_UNAVAILABLE: mission-agent requires a host-owned durable MissionDomainStore");
    }
    if (isMission) {
      this.missions!.begin(connection.robotId, {
        runId: request.runId,
        expectedRevision: request.expectedRevision!,
        args: request.args,
      });
    }
    const spec = this.agents.pluginSpec(route.pluginId);
    const controller = new AbortController();
    const remaining = request.deadlineMs - Date.now();
    if (remaining <= 0) throw new RangeError(`${event.type} deadline has expired`);
    const timer = setTimeout(
      () => controller.abort(new Error(`${event.type} terminal deadline expired`)),
      remaining,
    );
    timer.unref?.();
    let result: ExecutionResult;
    try {
      result = await this.agents.dispatch(
        connection.robotId,
        route.pluginId,
        {
          commandId: request.commandId,
          runId: request.runId,
          robotId: connection.robotId,
          principal: protocolPrincipal(connection),
          toolName: route.entryTool,
          args: request.args,
          deadlineMs: request.deadlineMs,
          sourceAgentId: event.source.id,
          sourceSessionId: connection.session?.sessionId ?? "protocol-v2",
          priorityTier: spec.priorityTier,
        },
        { signal: controller.signal },
      );
    } catch (error) {
      if (isMission) {
        this.missions!.fail(
          connection.robotId,
          request.runId,
          `mission terminal run failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort(new Error("Agent request settled"));
    }
    if (isMission) {
      return this.missionResultEvent(connection, route, request, result);
    }
    const succeeded = result.status === "succeeded";
    const payload: JsonObject = result.status === "succeeded"
      ? {
          commandId: request.commandId,
          targetPluginId: route.pluginId,
          status: result.status,
          canonical: structuredClone(result.canonicalJson),
        }
      : {
          commandId: request.commandId,
          targetPluginId: route.pluginId,
          status: result.status,
          errorCode: result.errorCode,
          reason: result.reason,
        };
    return {
      eventId: `agent-result:${randomUUID()}`,
      runId: request.runId,
      type: succeeded ? route.successEvent : route.failureEvent,
      severity: succeeded ? "info" : "error",
      source: { kind: "agent", id: route.pluginId },
      timestampMs: Date.now(),
      payload,
    };
  }

  private missionResultEvent(
    connection: RuntimeConnection,
    route: RequestRoute,
    request: ParsedAgentRequest,
    result: ExecutionResult,
  ): RobotEvent {
    if (result.status !== "succeeded") {
      const mission = this.missions!.fail(
        connection.robotId,
        request.runId,
        `mission terminal returned ${result.status}: ${result.reason}`,
      );
      return {
        eventId: `agent-result:${randomUUID()}`,
        runId: request.runId,
        type: route.failureEvent,
        severity: "error",
        source: { kind: "agent", id: route.pluginId },
        timestampMs: Date.now(),
        payload: {
          commandId: request.commandId,
          targetPluginId: route.pluginId,
          status: result.status,
          errorCode: result.errorCode,
          reason: result.reason,
          ...(mission === undefined ? {} : { mission: missionRecordJson(mission) }),
        },
      };
    }

    try {
      const terminal = parseMissionTerminal(result.canonicalJson, request.runId);
      const mission = this.missions!.commit(connection.robotId, terminal);
      const committed = terminal.state === "completed";
      return {
        eventId: `agent-result:${randomUUID()}`,
        runId: request.runId,
        type: committed ? route.successEvent : route.failureEvent,
        severity: committed ? "info" : "error",
        source: { kind: "agent", id: route.pluginId },
        timestampMs: Date.now(),
        payload: {
          commandId: request.commandId,
          targetPluginId: route.pluginId,
          status: result.status,
          canonical: structuredClone(result.canonicalJson),
          mission: missionRecordJson(mission),
        },
      };
    } catch (error) {
      this.missions!.fail(
        connection.robotId,
        request.runId,
        `invalid mission terminal commit: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
}

function parseAgentRequest(event: RobotEvent, route: RequestRoute): ParsedAgentRequest {
  const data = event.payload;
  const commandId = exactAliasedString(data, "commandId", "command_id");
  const runId = exactAliasedString(data, "runId", "run_id");
  const deadlineMs = exactAliasedNumber(data, "deadlineMs", "deadline_ms");
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= Date.now()) {
    throw new RangeError(`${event.type} deadlineMs must be a future epoch millisecond`);
  }
  if (event.runId !== undefined && event.runId !== runId) {
    throw new TypeError(`${event.type} structured runId does not match the event runId`);
  }
  const args = data.args;
  if (!isJsonObject(args)) throw new TypeError(`${event.type} args must be a JSON object`);
  const target = data.targetPluginId ?? data.target_plugin_id;
  if (target !== undefined && target !== route.pluginId) {
    throw new TypeError(`${event.type} target plugin does not match ${route.pluginId}`);
  }
  let expectedRevision: number | undefined;
  if (route.pluginId === "mission-agent") {
    expectedRevision = exactAliasedNumber(data, "expectedRevision", "expected_revision");
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new TypeError("mission.requested expectedRevision must be a non-negative safe integer");
    }
  }
  return {
    commandId,
    runId,
    deadlineMs,
    args: structuredClone(args),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

function exactAliasedString(value: JsonObject, camel: string, snake: string): string {
  const camelValue = value[camel];
  const snakeValue = value[snake];
  if (camelValue !== undefined && snakeValue !== undefined && camelValue !== snakeValue) {
    throw new TypeError(`${camel} and ${snake} conflict`);
  }
  const resolved = camelValue ?? snakeValue;
  if (typeof resolved !== "string" || resolved.trim() === "") {
    throw new TypeError(`${camel} is required`);
  }
  return resolved;
}

function exactAliasedNumber(value: JsonObject, camel: string, snake: string): number {
  const camelValue = value[camel];
  const snakeValue = value[snake];
  if (camelValue !== undefined && snakeValue !== undefined && camelValue !== snakeValue) {
    throw new TypeError(`${camel} and ${snake} conflict`);
  }
  const resolved = camelValue ?? snakeValue;
  if (typeof resolved !== "number") throw new TypeError(`${camel} is required`);
  return resolved;
}

function protocolPrincipal(connection: RuntimeConnection): Principal {
  const principal = connection.session?.principal;
  if (principal === undefined) throw new Error("Protocol v2 session principal is unavailable");
  return {
    id: principal.principal_id,
    kind: "agent",
    roles: [...principal.roles],
    ...(principal.attributes === undefined ? {} : { attributes: structuredClone(principal.attributes) }),
  };
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
