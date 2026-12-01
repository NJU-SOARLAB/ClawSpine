import type { JsonObject } from "@clawspine/core";

const object = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
/** Shared pure pre-admission check. No UUIDs, service calls, state writes or claims. */
export function missionSubmissionValidationReason(value: unknown): string | undefined {
  const prefix = "MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA: ";
  if (!object(value)) return `${prefix}OBJECT_REQUIRED: submit_mission arguments must be a JSON object`;
  if (Object.keys(value).some(key => key !== "objective" && key !== "context")) {
    return `${prefix}FORBIDDEN_FIELDS: submit_mission arguments contain forbidden host-owned fields`;
  }
  if (typeof value.objective !== "string" || value.objective.trim() === "") {
    return `${prefix}OBJECTIVE_REQUIRED: objective must be a non-empty string`;
  }
  if (value.objective.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value.objective)) {
    return `${prefix}OBJECTIVE_BOUNDS: objective must be at most 4096 printable characters`;
  }
  if (value.context !== undefined && !object(value.context)) return `${prefix}CONTEXT_OBJECT: context must be a JSON object`;
  return undefined;
}

/** Mirrors DSH 0.2.2-rc.5 native loop: empty => {}, invalid JSON => raw text. */
export function materializeNativeSubmissionArguments(raw: string): unknown {
  try { return raw ? JSON.parse(raw) : {}; } catch { return raw; }
}

export function missionSubmissionArgs(value: unknown): Readonly<{ objective: string; context?: JsonObject }> {
  const reason = missionSubmissionValidationReason(value);
  if (reason !== undefined) throw new TypeError(reason);
  const args = value as { objective: string; context?: JsonObject };
  return Object.freeze({ objective: args.objective,
    ...(args.context === undefined ? {} : { context: structuredClone(args.context) }) });
}
