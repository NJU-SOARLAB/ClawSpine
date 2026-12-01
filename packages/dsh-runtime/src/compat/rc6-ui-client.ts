/**
 * Browser-side DeepSeek Harness 0.2.2-rc.5 ABI facade.
 *
 * This module also owns the one upstream Chat registry declaration merge.
 * Client plugins extend `ClawSpineChatNodeDataMap`, so the preview package
 * name and its open-registry shape cannot leak into their source trees.
 */
export type { Context } from "@deepseek-ai/cordis";
export type {
  ConversationLocation,
  ConversationMatch,
  ConversationNodeContext,
  ConversationNodeDefinition,
  ConversationSnapshot,
  ConversationViewDefinition,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
export type {
  SessionListState,
  SessionSnapshot,
  UseProjection,
} from "@deepseek-ai/dsh-api-session-controller/client";
export type { ModelSelectionProjection } from "@deepseek-ai/dsh-agent/types";
export type {
  ClientConnectionRpc,
  ConnectionHandle,
  SessionId,
} from "@deepseek-ai/dsh-client-connection/client";
export type { PromptContentPart } from "@deepseek-ai/dsh-api-session-controller/types";
export type {
  ChatNode,
  ChatNodeViewProps,
} from "@deepseek-ai/dsh-client-ui-chat/client";
export type {
  ComposerChainProps,
  ConvViewProps,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
export type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
export type { ILayout } from "@deepseek-ai/dsh-client-ui-layout/client";
export type { RightbarOwnerProps } from "@deepseek-ai/dsh-client-ui-layout/client";
export type {
  ISidebarRight,
  SidebarRightTabDefinition,
  UseSidebarRightTabInfo,
} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
export type { SidebarFooterActionOwnerProps } from "@deepseek-ai/dsh-client-ui-sidebar/client";
export type { SessionEvent } from "@deepseek-ai/dsh-session/types";
export type {
  PtcDispatchEventData as CodeDispatchEventData,
  PtcDispatchStartEventData as CodeDispatchStartEventData,
} from "@deepseek-ai/dsh-tool-executor-ptc/types";
// Install the public root and session standard-slot declarations at this ABI edge.
export type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
export type {} from "@deepseek-ai/dsh-client-ui-session/client";
export type {} from "@deepseek-ai/dsh-client-ui-settings/client";
export type { ConnectionRpcResult as RpcResult } from "@deepseek-ai/dsh-client-connection/client";

import type { Context as ClientContext } from "@deepseek-ai/cordis";
export type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionSnapshot } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ConnectionHandle } from "@deepseek-ai/dsh-client-connection/client";
import type { SessionId } from "@deepseek-ai/dsh-client-connection/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ILayout } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { ISidebarRight } from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SidebarFooterActionOwnerProps } from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";

/** Root-slot standard props kept structural at the compatibility edge. */
export interface ClawSpineGlobalStandardProps {
  useSessions<S>(
    selector: (state: SessionListState) => S,
    equal?: (left: S, right: S) => boolean,
  ): S;
}

/** Public standard props supplied to every session-scoped slot entry. */
export interface ClawSpineSessionStandardProps extends ClawSpineGlobalStandardProps {
  readonly sessionId: SessionId;
  useSession<S>(
    selector: (state: SessionSnapshot) => S,
    equal?: (left: S, right: S) => boolean,
  ): S;
}

/**
 * Public runtime share retained for downstream composer-chain extensions.
 *
 * Keeping the alias here lets ClawSpine's browser plugin consume the official
 * per-Session InputMachine (`useInput` + `inputActions`) without importing an
 * upstream package-private store or duplicating its state machine.
 */
export type ClawSpineComposerRuntimeProps = PropsRuntime<"conversation.composer">;

/** Public owner + runtime share for the additive sidebar footer action seat. */
export type ClawSpineSidebarFooterProps = SidebarFooterActionOwnerProps
  & ClawSpineGlobalStandardProps;

/** Consumer-owned Chat payload keys forwarded into the upstream registry. */
export interface ClawSpineChatNodeDataMap {}

declare module "@deepseek-ai/dsh-client-ui-chat/client" {
  interface ChatNodeDataMap extends ClawSpineChatNodeDataMap {}
}

/** Keep Host and browser Connection faces isolated in dual-entry packages. */
export type ClawSpineClientContext = Omit<ClientContext, "connection" | "sidebarRight"> & {
  readonly connection: ConnectionHandle;
  readonly uiWorkspace: { openSession(id: SessionId): void };
  /** Public three-column panel controller used by the robot split view. */
  readonly layout: ILayout;
  /** Native docking/navigation operations; never access private panel stores. */
  readonly sidebarRight: ISidebarRight;
};
