import type { JsonObject, JsonValue } from "@clawspine/adapter-protocol";

export interface SafetyVerdict {
  readonly auditId: string;
  readonly verdict: "allow" | "block" | "emergency";
  readonly reason: string;
  readonly risk: "low" | "medium" | "high" | "critical";
}

export function structuredSafetyVerdict(value: JsonValue, auditId: string): SafetyVerdict {
  if (!isJsonObject(value)
    || value.auditId !== auditId
    || (value.verdict !== "allow" && value.verdict !== "block" && value.verdict !== "emergency")
    || typeof value.reason !== "string"
    || (value.risk !== "low" && value.risk !== "medium" && value.risk !== "high" && value.risk !== "critical")) {
    throw new TypeError("Safeguard returned an invalid structured terminal verdict");
  }
  return {
    auditId,
    verdict: value.verdict,
    reason: value.reason,
    risk: value.risk,
  };
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
