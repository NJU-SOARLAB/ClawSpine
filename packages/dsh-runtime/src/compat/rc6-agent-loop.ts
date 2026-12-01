/**
 * Public Harness server composition surface used by offline integration tests and
 * deployment plugins that need to mount the real loop/persistence services.
 * All preview package identities remain inside the compatibility boundary.
 */
export { Context } from "@deepseek-ai/cordis";
export { AgentRegistry } from "@deepseek-ai/dsh-agent";
export type { AssistantStreamFrame } from "@deepseek-ai/dsh-agent";
export { AgentLoop } from "@deepseek-ai/dsh-agent-loop";
export { ToolCallId, ToolCallId as CallId, LlmAdapter, LlmRuntime, expandAssistantStream } from "@deepseek-ai/dsh-llm";
export type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
export { SessionId, SessionStore } from "@deepseek-ai/dsh-session";
export type { SessionPersistence } from "@deepseek-ai/dsh-session-persistence";
export { apply as installJsonlSessionPersistence } from "@deepseek-ai/dsh-session-persistence-jsonl";
export { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
export { SessionController } from "@deepseek-ai/dsh-api-session-controller";
export type { SessionRequestId } from "@deepseek-ai/dsh-api-session-controller";
export { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
export { ToolRuntime } from "@deepseek-ai/dsh-tools";
export { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
export { PtcExecutor } from "@deepseek-ai/dsh-tool-executor-ptc";
