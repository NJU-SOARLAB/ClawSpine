/**
 * Core/server face of the only source directory allowed to import Harness.
 * Keeping the preview ABI behind `src/compat` makes an rc upgrade auditable.
 */
import type {
  ClawSpineMediaHost,
  ClawSpineDomainToolsPort,
  ClawSpineRobotModelHost,
  ClawSpineTelemetryPort,
} from "../service-contracts.js";

export { Context, Service } from "@deepseek-ai/cordis";
export type { Disposable } from "@deepseek-ai/cordis";
export { default as Schema } from "@deepseek-ai/schemastery";

export type {
  Agent,
  AgentCancelCause,
  AgentHandle,
  AgentOptions,
  AgentStatus,
  AgentSetup,
  AgentSetupCommit,
  CancelOptions,
  CreateAgentOptions,
  InboxTarget,
  PreStepDecision,
  ResumeAgentOptions,
} from "@deepseek-ai/dsh-agent";
export { installModelSelection } from "@deepseek-ai/dsh-agent";
export { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
export { ToolExecutionPipeline } from "@deepseek-ai/dsh-tools/pipeline";
import type {} from "@deepseek-ai/dsh-tool-executor-ptc/types";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "clawspine-runtime": { kind: "clawspine-runtime" };
    "clawspine-native-robot": { kind: "clawspine-native-robot" };
    "clawspine-body-event": { kind: "clawspine-body-event"; eventType: string; goalId?: string; epoch: number };
  }
}

export type {
  ImageAttachmentRef,
  ImageMediaType,
  SaveImageAttachment,
} from "@deepseek-ai/dsh-attachment";
export { AttachmentStore } from "@deepseek-ai/dsh-attachment";

export {
  createUserMessage,
  ReasoningEffortId,
  ToolCallId,
} from "@deepseek-ai/dsh-llm";
export type {
  ContentBlock,
  LlmCallConfig,
  LlmResolvedModelInfo,
  MessageId,
  MessageSource,
  ModelModality,
  UserMessage,
} from "@deepseek-ai/dsh-llm";

export { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
export type {
  SessionEvent,
  SessionId as SessionIdType,
} from "@deepseek-ai/dsh-session";
export type { JsonValue } from "@deepseek-ai/dsh-util-values";
export { snapshotJsonValue } from "@deepseek-ai/dsh-util-values";

export type {
  SessionPersistence,
} from "@deepseek-ai/dsh-session-persistence";
export { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
// Load the native model/selection Session event vocabulary without importing
// the Web controller into the running Host service graph.
import type {} from "@deepseek-ai/dsh-api-session-controller";

export { SessionTitleService } from "@deepseek-ai/dsh-session-title";
export type { SessionTitleSnapshot } from "@deepseek-ai/dsh-session-title";

export type {
  AssembleContext,
  PromptSection,
} from "@deepseek-ai/dsh-system-prompt";
export { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from "@deepseek-ai/dsh-system-prompt";

export {
  assertObjectJsonSchema,
  defineTool,
  ToolArgsError,
  validateJsonSchemaValue,
} from "@deepseek-ai/dsh-tools";
export type {
  ObjectJsonSchema,
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ToolExecutionToken,
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";

/**
 * Downstream ClawSpine plugins augment this host-neutral registry. The single
 * merge into Cordis stays here so preview package names never leak outward.
 */
export interface ClawSpineCordisContextServices {
  /** Optional: supplied by either the remote adapter or an in-process platform. */
  clawspineTelemetry?: ClawSpineTelemetryPort;
  /** Optional: supplied by the Web UI host and consumed by platform plugins. */
  clawspineMedia?: ClawSpineMediaHost;
  /** Optional: static model asset route, also owned by the Web UI host. */
  clawspineRobotModel?: ClawSpineRobotModelHost;
  /** Optional: supplied by the in-process Mission/HR domain tool plugin. */
  clawspineDomainTools?: ClawSpineDomainToolsPort;
}

declare module "@deepseek-ai/cordis" {
  interface Context extends ClawSpineCordisContextServices {}
}

/** Exact upstream versions this facade was compiled and contract-tested against. */
export const DSH_COMPATIBILITY = Object.freeze({
  harness: "0.2.2-rc.5",
  cordis: "4.1.0",
} as const);

/** @deprecated Import DSH_COMPATIBILITY. The rc6 facade path is a compatibility alias. */
export const DSH_RC6_COMPATIBILITY = DSH_COMPATIBILITY;
