import type {
  ClawSpineTelemetryPort,
  ClawSpineTelemetrySnapshot,
  ClawSpineToolProgressSnapshot,
} from "@clawspine/dsh-runtime";

export type {
  ClawSpineTelemetryPort,
  ClawSpineTelemetrySnapshot as RobotTelemetryPortSnapshot,
  ClawSpineToolProgressSnapshot as ToolProgressPortSnapshot,
} from "@clawspine/dsh-runtime";

export function isClawSpineTelemetryPort(value: unknown): value is ClawSpineTelemetryPort {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.getSnapshot === "function"
    && typeof candidate.listRobotIds === "function"
    && typeof candidate.subscribe === "function";
}
