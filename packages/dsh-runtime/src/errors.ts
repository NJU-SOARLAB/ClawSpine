export type ClawSpineDshErrorCode =
  | "COMPOSITION_REUSED"
  | "DUPLICATE_AGENT_PLUGIN"
  | "DUPLICATE_MODEL_ROLE"
  | "DUPLICATE_TERMINAL_RESULT"
  | "DUPLICATE_RUN_ID"
  | "AGENT_ALREADY_ACTIVE"
  | "AGENT_NOT_ACTIVE"
  | "AGENT_PLUGIN_MISMATCH"
  | "AGENT_RUN_BUSY"
  | "INVALID_AGENT_PLUGIN"
  | "INVALID_MODEL_ROLE"
  | "INVALID_TERMINAL_RESULT"
  | "MODEL_MODALITIES_UNKNOWN"
  | "MODEL_MODALITY_UNSUPPORTED"
  | "MODEL_ROUTE_MISMATCH"
  | "RUN_DEADLINE_EXPIRED"
  | "RUN_ID_CONFLICT"
  | "RUN_TERMINAL_MISSING"
  | "SESSION_PERSISTENCE_UNAVAILABLE"
  | "SESSION_PRESET_MISMATCH"
  | "SUPERVISOR_DISPOSED"
  | "TERMINAL_CHANNEL_DISPOSED"
  | "TERMINAL_DEADLINE_EXPIRED"
  | "TERMINAL_RUN_CANCELLED"
  | "UNKNOWN_AGENT_PLUGIN"
  | "UNTRUSTED_TOOL_INVOCATION"
  | "UNKNOWN_MODEL_ROLE"
  | "UNKNOWN_TERMINAL_RUN"
  | "UNKNOWN_TERMINAL_RESULT";

/** Stable error surface for channel adapters and deployment diagnostics. */
export class ClawSpineDshError extends Error {
  readonly code: ClawSpineDshErrorCode;

  constructor(code: ClawSpineDshErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ClawSpineDshError";
    this.code = code;
  }
}
