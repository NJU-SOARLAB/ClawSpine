import { createRequire } from "node:module";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createClawSpineSettingsCard, type RobotPluginSettings } from "../src/client/plugin-settings.js";

describe("native plugin settings mounted React card", () => {
  it("shows defaults, edits an option, and saves the actual submitted values", async () => {
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    vi.stubGlobal("window", window); vi.stubGlobal("document", window.document);
    vi.stubGlobal("navigator", { userAgent: "node" }); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { createRoot } = createRequire(import.meta.url)("react-dom/client") as {
      createRoot(node: Element): { render(node: ReactNode): void; unmount(): void };
    };
    const initial: RobotPluginSettings = {
      privilegedInfo: false, observations: { rgb: true, depth: true, thirdPerson: true, joints: true, odometry: true, contacts: true },
      allowSimulationRestart: true, asyncSimulation: false, renderQuality: "performance",
      logging: { full: false, rgb: true, depth: true, lowFrequencyImages: true, lowFrequencyIntervalS: 30 }, dashboard: { showDepth: true },
    };
    let settings = structuredClone(initial);
    const call = vi.fn(async (_channel: string, endpoint: string, payload: unknown) => {
      if (endpoint === "settings/update") settings = (payload as { settings: RobotPluginSettings }).settings;
      return { ok: true, value: { settings: structuredClone(settings), environment: "simulation" } };
    });
    const Card = createClawSpineSettingsCard({ connection: { rpc: { call } } } as never);
    const container = window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Card)); });
      expect(container.querySelector("li[data-clawspine-settings=true]")).not.toBeNull();
      const disclosure = container.querySelector("button[data-clawspine-settings-disclosure]")!;
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector("fieldset")).toBeNull();
      await act(async () => { disclosure.dispatchEvent(new window.Event("click", { bubbles: true })); });
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector("[data-clawspine-settings-chevron]")).not.toBeNull();
      const inputs = [...container.querySelectorAll("input[type=checkbox]")] as unknown as HTMLInputElement[];
      expect(inputs.map((input) => input.checked)).toEqual([
        false, true, true, true, true, true, true, true, false, false, true, true, true, true,
      ]);
      const select = container.querySelector("select")!;
      await act(async () => {
        (select.querySelector('option[value="balanced"]')! as HTMLOptionElement).selected = true;
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await act(async () => { disclosure.dispatchEvent(new window.Event("click", { bubbles: true })); });
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(disclosure.textContent).toContain("未保存");
      expect(container.querySelector("fieldset")).toBeNull();
      await act(async () => { disclosure.dispatchEvent(new window.Event("click", { bubbles: true })); });
      expect((container.querySelector("select") as HTMLSelectElement).value).toBe("balanced");
      const save = [...container.querySelectorAll("button")].find((button) => button.textContent === "保存设置")!;
      expect(save.disabled).toBe(false);
      await act(async () => { save.dispatchEvent(new window.Event("click", { bubbles: true })); });
      expect(call).toHaveBeenCalledWith("/clawspine-native", "settings/update", { settings: { ...initial, renderQuality: "balanced" } }, undefined);
      expect(container.textContent).toContain("已保存");
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(disclosure.textContent).not.toContain("未保存");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
