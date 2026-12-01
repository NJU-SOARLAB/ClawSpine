import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_TAB_ID,
  DASHBOARD_TAB_KIND,
  installSplitDashboard,
  scheduleInitialDashboard,
  SplitDashboardController,
} from "../src/client/split-dashboard.js";

describe("native docked Robot Dashboard", () => {
  it("remembers an explicit close after a page refresh without persisting native layout", () => {
    let enabled: boolean | undefined;
    const preference = { read: () => enabled, write: (value: boolean) => { enabled = value; } };
    const first = new SplitDashboardController(true, preference);
    first.allowAutomatic(false);
    const refreshed = new SplitDashboardController(true, preference);
    expect(refreshed.shouldAutoOpen("native-main")).toBe(false);
    refreshed.allowAutomatic(true);
    expect(new SplitDashboardController(true, preference).shouldAutoOpen("native-main")).toBe(true);
  });
  it("registers an additive native page without replacing rightbar, Tools, or Chat", () => {
    const disposeType = vi.fn();
    const disposeBody = vi.fn();
    const registerType = vi.fn(() => disposeType);
    const registerBody = vi.fn(() => disposeBody);
    const ctx = {
      sidebarRightTabs: { register: registerType },
      slots: { register: registerBody },
      connection: { rpc: {} },
    };
    const dispose = installSplitDashboard(ctx as never, new SplitDashboardController(), {} as never);
    expect(registerType).toHaveBeenCalledWith(expect.objectContaining({ id: DASHBOARD_TAB_ID, kind: DASHBOARD_TAB_KIND }));
    expect(registerBody).toHaveBeenCalledWith(expect.objectContaining({ name: "sidebar.right.pane.tab", key: DASHBOARD_TAB_ID }), expect.any(Function));
    expect(registerBody).toHaveBeenCalledOnce();
    dispose();
    expect(disposeType).toHaveBeenCalledOnce();
    expect(disposeBody).toHaveBeenCalledOnce();
  });

  it("tracks real native tab visibility per Session and preserves user close/collapse choices", () => {
    const controller = new SplitDashboardController();
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    expect(controller.shouldAutoOpen("mission")).toBe(true);
    const unbind = controller.bindTab("mission", "dashboard-1", closeFirst);
    controller.bindTab("safe", "dashboard-2", closeSecond);
    controller.visible("mission", "dashboard-1", true);
    expect(controller.isVisible("mission")).toBe(true);
    expect(controller.isVisible("safe")).toBe(false);
    controller.visible("mission", "dashboard-1", false);
    expect(controller.shouldAutoOpen("mission")).toBe(false);
    expect(controller.isVisible("mission")).toBe(false);
    unbind();
    controller.dispose();
    expect(closeFirst).not.toHaveBeenCalled();
    expect(closeSecond).toHaveBeenCalledOnce();
  });

  it("opens once after native mounting and never redirects a deferred request into another Session", async () => {
    vi.useFakeTimers();
    try {
      let current = "mission";
      const openTab = vi.fn().mockImplementationOnce(() => { throw new Error("native seat not mounted"); });
      const ctx = { sidebarRight: { openTab }, sessions: { list: { getSnapshot: () => sessionList({ current }) } } };
      const controller = new SplitDashboardController();
      const dispose = scheduleInitialDashboard(ctx as never, controller, "mission");
      await vi.advanceTimersByTimeAsync(25);
      expect(openTab).toHaveBeenCalledTimes(2);
      expect(openTab).toHaveBeenLastCalledWith(DASHBOARD_TAB_KIND);
      expect(controller.shouldAutoOpen("mission")).toBe(false);
      scheduleInitialDashboard(ctx as never, controller, "mission");
      await vi.runAllTimersAsync();
      expect(openTab).toHaveBeenCalledTimes(2);
      const cancel = scheduleInitialDashboard(ctx as never, controller, "safe");
      current = "coding";
      await vi.runAllTimersAsync();
      expect(openTab).toHaveBeenCalledTimes(2);
      cancel();
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the one-shot native open when its header unmounts", async () => {
    vi.useFakeTimers();
    try {
      const openTab = vi.fn();
      const ctx = { sidebarRight: { openTab }, sessions: { list: { getSnapshot: () => sessionList({ current: "mission" }) } } };
      const dispose = scheduleInitialDashboard(ctx as never, new SplitDashboardController(), "mission");
      dispose();
      await vi.runAllTimersAsync();
      expect(openTab).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects explicit close/collapse across newly selected Agents without treating a background tab as closed", () => {
    const controller = new SplitDashboardController();
    const signal = new AbortController();
    const unbind = controller.bindTab("mission", "dashboard", () => {}, signal.signal);
    controller.visible("mission", "dashboard", true);
    controller.visible("mission", "dashboard", false, true);
    expect(controller.shouldAutoOpen("navigation")).toBe(true);
    controller.visible("mission", "dashboard", false, false);
    expect(controller.shouldAutoOpen("navigation")).toBe(false);
    controller.allowAutomatic(true);
    expect(controller.shouldAutoOpen("navigation")).toBe(true);
    signal.abort();
    unbind();
    expect(controller.shouldAutoOpen("navigation")).toBe(false);
  });
});
