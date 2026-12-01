import { createRequire } from "node:module";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { NativeRobotControls } from "../src/client/native-controls.js";
import { robotSettingsStore, type RobotPluginSettings } from "../src/client/plugin-settings.js";

const initial: RobotPluginSettings = {
  privilegedInfo: false, observations: { rgb: true, depth: true, thirdPerson: true, joints: true, odometry: true, contacts: true },
  allowSimulationRestart: true, asyncSimulation: false, renderQuality: "performance",
  logging: { full: false, rgb: true, depth: true, lowFrequencyImages: true, lowFrequencyIntervalS: 30 }, dashboard: { showDepth: true },
};

async function mounted(options: { environment?: string; restart?: boolean; allow?: boolean; latched?: boolean } = {}) {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  vi.stubGlobal("window", window); vi.stubGlobal("document", window.document);
  vi.stubGlobal("navigator", { userAgent: "node" }); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = createRequire(import.meta.url)("react-dom/client") as {
    createRoot(node: Element): { render(node: ReactNode): void; unmount(): void };
  };
  const call = vi.fn().mockResolvedValue({ ok: true, value: {
    settings: { ...initial, allowSimulationRestart: options.allow ?? true }, environment: options.environment ?? "simulation",
    capabilities: { simulationRestart: options.restart ?? true },
  } });
  const rpc = { call } as never;
  await robotSettingsStore(rpc).refresh();
  call.mockClear(); call.mockResolvedValue({ ok: true, value: {} });
  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => { root.render(createElement(NativeRobotControls, { rpc, latched: options.latched ?? false })); });
  const button = (name: string): HTMLButtonElement | null => container.querySelector(`button[aria-label="${name}"]`);
  const click = async (name: string) => {
    await act(async () => { button(name)!.dispatchEvent(new window.Event("click", { bubbles: true })); });
  };
  const dispose = async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); };
  return { container, call, button, click, dispose };
}

describe("authenticated native Dashboard human controls", () => {
  it("resets the whole simulation through the existing human lifecycle endpoint, once, with visible completion", async () => {
    const ui = await mounted();
    try {
      let finish!: (value: unknown) => void;
      ui.call.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      await ui.click("Reset simulation");
      expect(ui.call).toHaveBeenCalledExactlyOnceWith("/clawspine-native", "restart", {});
      expect(ui.button("Reset simulation")?.disabled).toBe(true);
      expect(ui.button("Stop robot")?.disabled).toBe(false);
      expect(ui.container.textContent).toContain("等待机器人重新连接");
      await ui.click("Reset simulation");
      expect(ui.call).toHaveBeenCalledTimes(1);
      await act(async () => { finish({ ok: true, value: { automaticMotionReplay: false } }); });
      expect(ui.button("Reset simulation")?.disabled).toBe(false);
      expect(ui.container.textContent).toContain("仿真已重置");
      expect(ui.container.textContent).toContain("会话与历史记录未清除");
    } finally { await ui.dispose(); }
  });

  it.each([
    { environment: "real" }, { environment: "unknown" }, { restart: false },
  ])("does not invent simulation reset for %j", async (options) => {
    const ui = await mounted(options);
    try { expect(ui.button("Reset simulation")).toBeNull(); expect(ui.button("Stop robot")).not.toBeNull(); }
    finally { await ui.dispose(); }
  });

  it("honors the human restart setting without hiding its reason", async () => {
    const ui = await mounted({ allow: false });
    try {
      expect(ui.button("Reset simulation")?.disabled).toBe(true);
      expect(ui.button("Reset simulation")?.title).toContain("disabled in Settings");
      await ui.click("Reset simulation"); expect(ui.call).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("shows actual reset failures and permits retry instead of declaring a successful reset", async () => {
    const ui = await mounted();
    try {
      ui.call.mockResolvedValueOnce({ ok: false, error: { code: "unavailable", message: "owned simulator unavailable" } });
      await ui.click("Reset simulation");
      expect(ui.container.textContent).toContain("重置失败：owned simulator unavailable");
      expect(ui.container.textContent).not.toContain("仿真已重置");
      expect(ui.button("Reset simulation")?.disabled).toBe(false);
      await ui.click("Reset simulation"); expect(ui.call).toHaveBeenCalledTimes(2);
    } finally { await ui.dispose(); }
  });

  it("keeps Stop operational during reset and never clears a newer stop with a late reset reply", async () => {
    const ui = await mounted();
    try {
      let finish!: (value: unknown) => void;
      ui.call.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      await ui.click("Reset simulation");
      await ui.click("Stop robot");
      expect(ui.call).toHaveBeenLastCalledWith("/clawspine-native", "stop", {});
      expect(ui.button("Resume robot")?.disabled).toBe(true);
      await act(async () => { finish({ ok: true, value: {} }); });
      expect(ui.container.textContent).toContain("人工停止已锁存");
      expect(ui.container.textContent).not.toContain("仿真已重置");
      expect(ui.button("Resume robot")?.disabled).toBe(false);
      await ui.click("Resume robot");
      expect(ui.call).toHaveBeenLastCalledWith("/clawspine-native", "resume", {});
    } finally { await ui.dispose(); }
  });
});
