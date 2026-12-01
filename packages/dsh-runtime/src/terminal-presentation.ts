import type { JsonValue } from "@clawspine/core";

/** Stable durable marker written into rc.6 `tool/result.meta`. */
export const TERMINAL_RESULT_PRESENTATION_KIND = "clawspine.terminal-result.v1" as const;

/**
 * Browser-safe wire shape used by replay UIs. It deliberately describes the
 * public tool call, not any execution-local Agent or registry object.
 */
export interface TerminalResultPresentationMeta {
  readonly [key: string]: JsonValue;
  readonly kind: typeof TERMINAL_RESULT_PRESENTATION_KIND;
  readonly terminalResult: string;
  readonly toolName: string;
  readonly correlationId: string;
  readonly parameters: JsonValue;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrow replayed, untrusted Session metadata without importing Harness. */
export function isTerminalResultPresentationMeta(
  value: unknown,
): value is TerminalResultPresentationMeta {
  return isRecord(value)
    && value.kind === TERMINAL_RESULT_PRESENTATION_KIND
    && typeof value.terminalResult === "string"
    && value.terminalResult.length > 0
    && typeof value.toolName === "string"
    && value.toolName.length > 0
    && typeof value.correlationId === "string"
    && value.correlationId.length > 0
    && value.parameters !== undefined;
}
