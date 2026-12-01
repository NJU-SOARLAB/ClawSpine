import { currentSession } from "./current-session.js";
import type { CSSProperties, ReactNode } from "react";
import { createElement as h, useEffect, useSyncExternalStore } from "react";
import type {
  ClawSpineClientContext,
  ClawSpineSessionStandardProps,
  SidebarRightTabDefinition,
  UseSidebarRightTabInfo,
} from "@clawspine/dsh-runtime/compat/ui-client";
import { createRobotDashboardView } from "./dashboard.js";
import type { AgentDirectorySource } from "./agent-directory.js";
import { robotIcon } from "./robot-icon.js";
import { nativeSessionTargets, type NativeSessionViewTarget } from "./native-session-view.js";
import { EMPTY_ROBOT_DIRECTORY, type RobotDirectorySource } from "./robot-directory.js";

const emptyRobots: RobotDirectorySource = {
  getSnapshot: () => EMPTY_ROBOT_DIRECTORY,
  subscribe: () => () => {},
};

export const DASHBOARD_TAB_KIND = "clawspine.robot-dashboard";
export const DASHBOARD_TAB_ID = "@clawspine/dsh-ui/robot-dashboard";

/** A normal native page type, alongside file previews and Tool details. */
export const DASHBOARD_TAB_DEFINITION: SidebarRightTabDefinition = {
  id: DASHBOARD_TAB_ID,
  kind: DASHBOARD_TAB_KIND,
  title: () => "Robot Dashboard",
  guide: [{
    id: DASHBOARD_TAB_ID,
    order: 10,
    title: () => "Robot Dashboard",
    description: () => "相机、3D 机器人和运行状态；可与文件或工具详情并排停靠。",
    icon: () => robotIcon(20),
  }],
};

/** Only plugin navigation preferences live here; DSH owns all layout state. */
export interface DashboardAutoOpenPreference {
  read(): boolean | undefined;
  write(enabled: boolean): void;
}

const browserPreference: DashboardAutoOpenPreference = {
  read() {
    try {
      const value = globalThis.localStorage?.getItem("clawspine.dashboard.auto-open");
      return value === "false" ? false : value === "true" ? true : undefined;
    } catch { return undefined; }
  },
  write(enabled) {
    try { globalThis.localStorage?.setItem("clawspine.dashboard.auto-open", String(enabled)); } catch {}
  },
};

export class SplitDashboardController {
  readonly #opened = new Set<string>();
  readonly #tabs = new Map<string, { sessionId: string; visible: boolean; seen: boolean; close: () => void }>();
  readonly #listeners = new Set<() => void>();
  #automatic: boolean;
  #disposed = false;

  constructor(defaultEnabled = true, private readonly preference = browserPreference) {
    this.#automatic = preference.read() ?? defaultEnabled;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  shouldAutoOpen(sessionId: string): boolean {
    return this.#automatic && !this.#opened.has(sessionId);
  }

  opened(sessionId: string): void {
    this.#opened.add(sessionId);
  }

  allowAutomatic(enabled: boolean): void {
    this.#automatic = enabled;
    this.preference.write(enabled);
  }

  attach(): void { this.#disposed = false; }

  isVisible(sessionId: string): boolean {
    return [...this.#tabs.values()].some((tab) => tab.sessionId === sessionId && tab.visible);
  }

  bindTab(sessionId: string, tabId: string, close: () => void, signal?: AbortSignal): () => void {
    const key = `${sessionId}:${tabId}`;
    const record = { sessionId, visible: false, seen: false, close };
    this.#tabs.set(key, record);
    this.opened(sessionId);
    return () => {
      if (this.#tabs.get(key) !== record) return;
      if (!this.#disposed && signal?.aborted) this.allowAutomatic(false);
      this.#tabs.delete(key);
      this.#changed();
    };
  }

  visible(sessionId: string, tabId: string, visible: boolean, expanded = true): void {
    const record = this.#tabs.get(`${sessionId}:${tabId}`);
    if (record?.seen && !expanded) this.allowAutomatic(false);
    if (record === undefined || record.visible === visible) return;
    record.visible = visible;
    record.seen ||= visible;
    this.#changed();
  }

  dispose(): void {
    this.#disposed = true;
    const tabs = [...this.#tabs.values()];
    this.#tabs.clear();
    this.#opened.clear();
    // Occurrence-bound public actions target their owning Session even after
    // navigation. Other native right-sidebar tabs remain intact.
    for (const tab of tabs) tab.close();
    this.#changed();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

/** Native mounted-seat binding is published after React commits the rightbar. */
export function scheduleInitialDashboard(
  ctx: ClawSpineClientContext,
  controller: SplitDashboardController,
  sessionId: string,
): () => void {
  let cancelled = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const open = (): void => {
    if (cancelled || !controller.shouldAutoOpen(sessionId)
      || currentSession(ctx.sessions.list.getSnapshot()) !== sessionId) return;
    try {
      ctx.sidebarRight.openTab(DASHBOARD_TAB_KIND);
      controller.opened(sessionId);
    } catch {
      // No private store reach-through: wait briefly for the native mounted
      // right-sidebar binding. Session switch/unmount cancels these retries.
      if (++attempts < 40) timer = setTimeout(open, 25);
    }
  };
  timer = setTimeout(open, 0);
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

const buttonStyle: CSSProperties = {
  display: "inline-flex", alignItems: "center", gap: 6,
  height: 28, padding: "0 9px", borderRadius: 8,
  border: "1px solid var(--dsw-alias-border-l2, #d9dde5)",
  color: "var(--dsw-alias-label-secondary, #4b5563)",
  background: "var(--dsw-alias-bg-base, #fff)",
  font: "inherit", fontSize: 12, whiteSpace: "nowrap", cursor: "pointer",
};

/** A compact native-header shortcut; the native panel remains the sole owner. */
export function createSplitDashboardToggle(
  ctx: ClawSpineClientContext,
  controller: SplitDashboardController,
  directory: AgentDirectorySource,
  nativeTarget?: NativeSessionViewTarget,
  robotDirectory: RobotDirectorySource = emptyRobots,
) {
  return function SplitDashboardToggle(props: ClawSpineSessionStandardProps): ReactNode {
    const visible = useSyncExternalStore(controller.subscribe,
      () => controller.isVisible(props.sessionId), () => false);
    const roster = useSyncExternalStore(directory.subscribe, directory.getSnapshot, directory.getSnapshot);
    const robots = useSyncExternalStore(robotDirectory.subscribe, robotDirectory.getSnapshot, robotDirectory.getSnapshot);
    const managed = nativeSessionTargets(robots, nativeTarget).some((binding) => binding.sessionId === props.sessionId)
      || (roster.runtimeAvailable && roster.agents.some((agent) => agent.sessionId === props.sessionId));
    useEffect(() => {
      if (managed) return scheduleInitialDashboard(ctx, controller, props.sessionId);
    }, [managed, props.sessionId]);
    if (!managed) return null;

    return h("button", {
      type: "button",
      "data-clawspine-split-toggle": visible ? "open" : "closed",
      "aria-pressed": visible,
      title: visible ? "收起机器人 Dashboard" : "在原生侧栏打开机器人 Dashboard",
      style: visible ? {
        ...buttonStyle,
        color: "var(--dsw-alias-state-business-primary, #246bfd)",
        borderColor: "var(--dsw-alias-state-business-primary, #246bfd)",
        background: "var(--dsw-alias-state-business-tertiary, #eef4ff)",
      } : buttonStyle,
      onClick: () => {
        controller.opened(props.sessionId);
        if (visible && ctx.sidebarRight.isExpanded()) {
          controller.allowAutomatic(false);
          ctx.sidebarRight.toggleExpanded();
        } else {
          controller.allowAutomatic(true);
          ctx.sidebarRight.openTab(DASHBOARD_TAB_KIND);
        }
      },
    }, robotIcon(15), "Dashboard");
  };
}

type DashboardTabProps = Pick<ClawSpineSessionStandardProps, "sessionId"> & {
  readonly useTabInfo: UseSidebarRightTabInfo;
};

export function createNativeDashboardTab(
  ctx: ClawSpineClientContext,
  controller: SplitDashboardController,
  directory: AgentDirectorySource,
  nativeTarget?: NativeSessionViewTarget,
  robotDirectory: RobotDirectorySource = emptyRobots,
) {
  const Dashboard = createRobotDashboardView(ctx, { mode: "split" });
  return function NativeRobotDashboardTab(props: DashboardTabProps): ReactNode {
    const { tab, sidebar } = props.useTabInfo();
    const roster = useSyncExternalStore(directory.subscribe, directory.getSnapshot, directory.getSnapshot);
    const robots = useSyncExternalStore(robotDirectory.subscribe, robotDirectory.getSnapshot, robotDirectory.getSnapshot);
    const robotId = nativeSessionTargets(robots, nativeTarget).find((binding) => binding.sessionId === props.sessionId)?.robotId
      ?? roster.agents.find((agent) => agent.sessionId === props.sessionId)?.robotId;
    useEffect(() => controller.bindTab(props.sessionId, tab.id, () => tab.actions.close(), tab.signal), [props.sessionId, tab.id, tab.actions, tab.signal]);
    useEffect(() => {
      controller.visible(props.sessionId, tab.id, tab.visible, sidebar.expanded);
      return () => controller.visible(props.sessionId, tab.id, false);
    }, [props.sessionId, tab.id, tab.visible, sidebar.expanded]);
    return h(Dashboard, {
      sessionId: props.sessionId,
      visible: tab.visible,
      ...(robotId === undefined ? {} : { robotId }),
      onClose: () => {
        controller.allowAutomatic(false);
        tab.actions.close();
      },
    });
  };
}

/** Register an additive native docking page; never occupy rightbar itself. */
export function installSplitDashboard(
  ctx: ClawSpineClientContext,
  controller: SplitDashboardController,
  directory: AgentDirectorySource,
  nativeTarget?: NativeSessionViewTarget,
  robotDirectory?: RobotDirectorySource,
): () => void {
  controller.attach();
  const disposeType = ctx.sidebarRightTabs.register(DASHBOARD_TAB_DEFINITION);
  const disposeBody = ctx.slots.register({
    name: "sidebar.right.pane.tab",
    key: DASHBOARD_TAB_ID,
    registrant: "@clawspine/dsh-ui",
  }, createNativeDashboardTab(ctx, controller, directory, nativeTarget, robotDirectory));
  return () => {
    controller.dispose();
    disposeBody();
    disposeType();
  };
}
