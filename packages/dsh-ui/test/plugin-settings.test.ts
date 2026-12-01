import { describe, expect, it, vi } from "vitest";
import { RobotSettingsStore, type RobotPluginSettings } from "../src/client/plugin-settings.js";

const settings: RobotPluginSettings = {
  privilegedInfo: false,
  observations: { rgb: true, depth: true, thirdPerson: true, joints: true, odometry: true, contacts: true },
  allowSimulationRestart: true, asyncSimulation: false, renderQuality: "performance",
  logging: { full: false, rgb: true, depth: true, lowFrequencyImages: true, lowFrequencyIntervalS: 30 },
  dashboard: { showDepth: true },
};

describe("ClawSpine Host-owned settings projection", () => {
  it("reads real settings and updates through the authenticated native connection", async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, value: { settings, environment: "simulation", capabilities: { simulationRestart: true } } });
    const store = new RobotSettingsStore({ call } as never);
    const listener = vi.fn(); const dispose = store.subscribe(listener);
    await store.refresh();
    expect(store.getSnapshot()).toMatchObject({ settings, environment: "simulation", capabilities: { simulationRestart: true } });
    expect(call).toHaveBeenLastCalledWith("/clawspine-native", "settings", {}, undefined);
    const changed = { ...settings, dashboard: { showDepth: false } };
    call.mockResolvedValue({ ok: true, value: { settings: changed, environment: "simulation" } });
    await store.update(changed);
    expect(call).toHaveBeenLastCalledWith("/clawspine-native", "settings/update", { settings: changed }, undefined);
    expect(store.getSnapshot().settings?.dashboard.showDepth).toBe(false);
    expect(listener).toHaveBeenCalled(); dispose();
  });
  it("does not manufacture success on save failure or discard existing settings", async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, value: { settings, environment: "simulation" } });
    const store = new RobotSettingsStore({ call } as never);
    await store.refresh();
    call.mockResolvedValue({ ok: false, error: { code: "unavailable", message: "body unavailable" } });
    await expect(store.update({ ...settings, asyncSimulation: true })).rejects.toThrow("body unavailable");
    expect(store.getSnapshot()).toMatchObject({ settings, saving: false, error: "body unavailable" });
  });
  it("keeps the same settings reference on unchanged refresh and rejects stale pre-save reads", async () => {
    const call = vi.fn().mockResolvedValue({ ok: true, value: { settings } });
    const store = new RobotSettingsStore({ call } as never);
    await store.refresh(); const initial = store.getSnapshot().settings;
    call.mockResolvedValue({ ok: true, value: { settings: structuredClone(settings) } });
    await store.refresh(); expect(store.getSnapshot().settings).toBe(initial);
    let finish!: (value: unknown) => void;
    call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const oldRead = store.refresh();
    const next = { ...settings, asyncSimulation: true };
    call.mockResolvedValueOnce({ ok: true, value: { settings: next } });
    await store.update(next);
    finish({ ok: true, value: { settings } }); await oldRead;
    expect(store.getSnapshot().settings?.asyncSimulation).toBe(true);
  });
});
