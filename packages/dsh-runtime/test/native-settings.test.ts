import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { DEFAULT_NATIVE_ROBOT_SETTINGS, mergeNativeRobotSettings, NativeRobotSettingsStore } from "../src/native-settings.js";

it("uses compact, nonprivileged defaults and rejects malformed preferences", () => {
  expect(DEFAULT_NATIVE_ROBOT_SETTINGS).toMatchObject({ privilegedInfo: false, allowSimulationRestart: true, asyncSimulation: false,
    logging: { full: false, lowFrequencyImages: true }, dashboard: { showDepth: true } });
  expect(mergeNativeRobotSettings(DEFAULT_NATIVE_ROBOT_SETTINGS, { observations: { rgb: false } })).toMatchObject({ observations: { rgb: false, depth: true } });
  for (const patch of [{ privilegedInfo: "yes" }, { observations: null }, { logging: { lowFrequencyIntervalS: 0 } }, { renderQuality: "ultra" }, { arbitrary: true }]) {
    expect(() => mergeNativeRobotSettings(DEFAULT_NATIVE_ROBOT_SETTINGS, patch)).toThrow();
  }
});
it("serializes independent nested edits and restores them without losing defaults", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clawspine-settings-store-")), path = join(directory, "prefs.json");
  try {
    const store = new NativeRobotSettingsStore(path); await store.load();
    await Promise.all([store.update({ observations: { rgb: false } }), store.update({ observations: { depth: false } })]);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ observations: { rgb: false, depth: false, contacts: true } });
    const restored = new NativeRobotSettingsStore(path); await restored.load();
    expect(restored.get()).toEqual(store.get());
    const detached = store.get(); detached.privilegedInfo = true; expect(store.get().privilegedInfo).toBe(false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
