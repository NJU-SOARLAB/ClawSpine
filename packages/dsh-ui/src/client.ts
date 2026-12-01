import type { ClawSpineClientContext } from "@clawspine/dsh-runtime/compat/ui-client";
import { LifecycleNodeView } from "./client/components.js";
import {
  installAgentSessionHeader,
  installMissionOperatorAutoOpen,
} from "./client/agent-session-switcher.js";
import { AgentDirectoryStore } from "./client/agent-directory.js";
import { installNativeAgentConversation } from "./client/native-agent-conversation.js";
import { installManagedAgentModelControl } from "./client/managed-agent-model.js";
import { createRobotDashboardView } from "./client/dashboard.js";
import { CLAWSPINE_LIFECYCLE_DEFINITIONS } from "./client/lifecycle.js";
import { createRobotAgentSidebar } from "./client/robot-agent-sidebar.js";
import { parseInitialAgentFragment } from "./client/initial-agent.js";
import { installNativeRobotAutoOpen, parseNativeSessionFragment } from "./client/native-session-view.js";
import { RobotDirectoryStore } from "./client/robot-directory.js";
import { createClawSpineSettingsCard, robotSettingsStore } from "./client/plugin-settings.js";
import {
  createSplitDashboardToggle,
  installSplitDashboard,
  SplitDashboardController,
} from "./client/split-dashboard.js";

export const name = "clawspine-dsh-ui-client";
export const inject = ["connection", "slots", "uiConversation", "sessions", "uiWorkspace", "sidebarRight", "sidebarRightTabs"] as const;

export function apply(ctx: ClawSpineClientContext): void {
  const fragment = globalThis.location?.hash ?? "";
  const nativeTarget = parseNativeSessionFragment(fragment);
  const initialTarget = nativeTarget === undefined ? parseInitialAgentFragment(fragment) : null;
  const splitDashboard = new SplitDashboardController(true);
  const directory = new AgentDirectoryStore(ctx.connection.rpc);
  const robots = new RobotDirectoryStore(ctx.connection.rpc);
  ctx.effect(() => directory.start(), "clawspine-ui: shared Host Agent directory");
  ctx.effect(() => robots.start(), "clawspine-ui: shared platform robot discovery");
  ctx.effect(() => robotSettingsStore(ctx.connection.rpc).start(), "clawspine-ui: Host-owned plugin settings");
  ctx.effect(
    () => installNativeAgentConversation(ctx, directory, nativeTarget ?? undefined, robots),
    "clawspine-ui: native first-message Chat for managed robot Sessions",
  );
  ctx.effect(() => installNativeRobotAutoOpen(ctx, robots,
    nativeTarget === undefined && initialTarget !== undefined ? null : nativeTarget),
  "clawspine-ui: root entry existing native Session presentation");
  ctx.effect(
    () => installMissionOperatorAutoOpen(ctx, directory, initialTarget),
    "clawspine-ui: initial Mission Operator native session",
  );

  ctx.effect(() => {
    const disposers = CLAWSPINE_LIFECYCLE_DEFINITIONS.map((definition) =>
      ctx.uiConversation.events.register(definition));
    return () => {
      for (const dispose of disposers.reverse()) dispose();
    };
  }, "clawspine-ui: replayable lifecycle definitions");

  ctx.effect(() => {
    const disposeSettings = ctx.slots.inject("settings.plugins.tab", () =>
      ctx.slots.register({
        name: "settings.plugins.tab",
        id: "clawspine",
        order: 50,
        label: () => "ClawSpine",
        registrant: "@clawspine/dsh-ui",
      }, createClawSpineSettingsCard(ctx)));
    const disposeAgentSwitcher = ctx.slots.inject("conversation.session.header.actions", () =>
      installAgentSessionHeader(ctx, directory));
    const disposeSplitToggle = ctx.slots.inject("conversation.session.header.utilities", () =>
      ctx.slots.register({
        name: "conversation.session.header.utilities",
        id: "clawspine.split-dashboard-toggle",
        order: 40,
        registrant: "@clawspine/dsh-ui",
      }, createSplitDashboardToggle(ctx, splitDashboard, directory, nativeTarget ?? undefined, robots)));
    const disposeRobotSidebar = ctx.slots.inject("sidebar.footer.action", () =>
      ctx.slots.register({
        name: "sidebar.footer.action",
        id: "clawspine.robot-agent-tree",
        order: 10,
        registrant: "@clawspine/dsh-ui",
      }, createRobotAgentSidebar(ctx, directory, robots)));
    const disposeModelControl = ctx.slots.inject("conversation.input.model", () =>
      installManagedAgentModelControl(ctx, directory));
    const disposeSplitDashboard = ctx.slots.inject("sidebar.right.pane.tab", () =>
      installSplitDashboard(ctx, splitDashboard, directory, nativeTarget ?? undefined, robots));
    const disposeDashboard = ctx.slots.inject("conversation.view", () =>
      ctx.slots.register({
        name: "conversation.view",
        id: "clawspine.dashboard",
        order: 20,
        label: "Dashboard",
        registrant: "@clawspine/dsh-ui",
      }, createRobotDashboardView(ctx)));
    const disposeLifecycle = ctx.slots.inject("conversation.chat.node", () =>
      ctx.slots.register({
        name: "conversation.chat.node",
        key: "clawspine-lifecycle",
        locale: "chat",
        registrant: "@clawspine/dsh-ui",
      }, LifecycleNodeView));
    return () => {
      disposeLifecycle();
      disposeDashboard();
      disposeSplitDashboard();
      disposeModelControl();
      disposeRobotSidebar();
      disposeSplitToggle();
      disposeAgentSwitcher();
      disposeSettings();
    };
  }, "clawspine-ui: native Agent navigation, resizable robot split, Dashboard view and lifecycle slots");
}
