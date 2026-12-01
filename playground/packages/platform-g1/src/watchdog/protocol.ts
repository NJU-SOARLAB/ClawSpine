import type { JointStateMessage, TwistMessage } from "../ros-port.js";
import type { SonicControlGoal } from "../sonic/control-goal.js";

interface RequestBase {
  readonly requestId: string;
  readonly leaseId: string;
}

export type WatchdogRequest =
  | (RequestBase & { readonly type: "acquire"; readonly ownerId: string })
  | (RequestBase & { readonly type: "heartbeat" })
  | (RequestBase & { readonly type: "twist"; readonly message: TwistMessage })
  | (RequestBase & { readonly type: "joint"; readonly message: JointStateMessage })
  /**
   * A SONIC whole-body goal travels as the structured intent, not as encoded
   * bytes, so the watchdog process re-validates and encodes it before it becomes
   * the only thing published on the wire.
   */
  | (RequestBase & { readonly type: "sonic"; readonly goal: SonicControlGoal })
  | (RequestBase & { readonly type: "release" });

export type WatchdogResponse =
  | { readonly requestId: string; readonly ok: true }
  | { readonly requestId: string; readonly ok: false; readonly error: string };

export function parseWatchdogRequest(line: string): WatchdogRequest {
  const value: unknown = JSON.parse(line);
  if (value === null || typeof value !== "object") throw new TypeError("request must be an object");
  const request = value as Record<string, unknown>;
  if (
    typeof request.requestId !== "string" ||
    typeof request.leaseId !== "string" ||
    typeof request.type !== "string"
  ) {
    throw new TypeError("requestId, leaseId and type are required strings");
  }
  if (request.type === "acquire") {
    if (typeof request.ownerId !== "string") throw new TypeError("ownerId is required");
    return request as unknown as WatchdogRequest;
  }
  if (request.type === "heartbeat" || request.type === "release") {
    return request as unknown as WatchdogRequest;
  }
  if (request.type === "twist" || request.type === "joint") {
    if (request.message === null || typeof request.message !== "object") {
      throw new TypeError("message is required");
    }
    return request as unknown as WatchdogRequest;
  }
  if (request.type === "sonic") {
    if (request.goal === null || typeof request.goal !== "object" || Array.isArray(request.goal)) {
      throw new TypeError("goal is required");
    }
    return request as unknown as WatchdogRequest;
  }
  throw new TypeError(`unsupported watchdog request type '${request.type}'`);
}
