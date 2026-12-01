import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { Schema } from "./compat/index.js";

/** Human plugin preferences, not an agent policy language or a code sandbox. */
export interface NativeRobotSettings {
  privilegedInfo: boolean;
  observations: { rgb: boolean; depth: boolean; thirdPerson: boolean; joints: boolean; odometry: boolean; contacts: boolean };
  allowSimulationRestart: boolean;
  asyncSimulation: boolean;
  renderQuality: "performance" | "balanced" | "quality";
  logging: { full: boolean; rgb: boolean; depth: boolean; lowFrequencyImages: boolean; lowFrequencyIntervalS: number };
  dashboard: { showDepth: boolean };
}
export const DEFAULT_NATIVE_ROBOT_SETTINGS: Readonly<NativeRobotSettings> = Object.freeze({
  privilegedInfo: false,
  observations: Object.freeze({ rgb: true, depth: true, thirdPerson: true, joints: true, odometry: true, contacts: true }),
  allowSimulationRestart: true, asyncSimulation: false, renderQuality: "performance",
  logging: Object.freeze({ full: false, rgb: true, depth: true, lowFrequencyImages: true, lowFrequencyIntervalS: 30 }),
  dashboard: Object.freeze({ showDepth: true }),
});
export const NativeRobotSettingsSchema = Schema.object({
  privilegedInfo: Schema.boolean().default(false),
  observations: Schema.object({ rgb: Schema.boolean().default(true), depth: Schema.boolean().default(true),
    thirdPerson: Schema.boolean().default(true), joints: Schema.boolean().default(true),
    odometry: Schema.boolean().default(true), contacts: Schema.boolean().default(true) }),
  allowSimulationRestart: Schema.boolean().default(true), asyncSimulation: Schema.boolean().default(false),
  renderQuality: Schema.union(["performance", "balanced", "quality"]).default("performance"),
  logging: Schema.object({ full: Schema.boolean().default(false), rgb: Schema.boolean().default(true), depth: Schema.boolean().default(true),
    lowFrequencyImages: Schema.boolean().default(true), lowFrequencyIntervalS: Schema.number().min(1).max(3600).default(30) }),
  dashboard: Schema.object({ showDepth: Schema.boolean().default(true) }),
}) as Schema<NativeRobotSettings>;

export function mergeNativeRobotSettings(current: Readonly<NativeRobotSettings>, patch: unknown): NativeRobotSettings {
  const result = structuredClone(current);
  function merge(target: Record<string, unknown>, delta: unknown, prefix: string) {
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) throw new Error(`SETTINGS_OBJECT_REQUIRED:${prefix}`);
    for (const [key, value] of Object.entries(delta)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!Object.hasOwn(target, key)) throw new Error(`SETTINGS_UNKNOWN:${path}`);
      if (typeof target[key] === "object") { merge(target[key] as Record<string, unknown>, value, path); continue; }
      if (typeof target[key] === "boolean" && typeof value !== "boolean") throw new Error(`SETTINGS_BOOLEAN_REQUIRED:${path}`);
      if (path === "renderQuality" && !["performance", "balanced", "quality"].includes(value as string)) throw new Error("SETTINGS_RENDER_QUALITY_INVALID");
      if (path === "logging.lowFrequencyIntervalS" && (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 3600)) throw new Error("SETTINGS_IMAGE_INTERVAL_INVALID");
      target[key] = value;
    }
  }
  merge(result as unknown as Record<string, unknown>, patch, "");
  return result;
}

export class NativeRobotSettingsStore {
  #value = structuredClone(DEFAULT_NATIVE_ROBOT_SETTINGS);
  #queue: Promise<void> = Promise.resolve();
  readonly #listeners = new Set<(settings: NativeRobotSettings) => void>();
  constructor(readonly path: string) {}
  async load(): Promise<void> {
    try { this.#value = mergeNativeRobotSettings(DEFAULT_NATIVE_ROBOT_SETTINGS, JSON.parse(await readFile(this.path, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; await this.#persist(this.#value); }
  }
  get(): NativeRobotSettings { return structuredClone(this.#value); }
  subscribe(listener: (settings: NativeRobotSettings) => void): () => void { this.#listeners.add(listener); return () => { this.#listeners.delete(listener); }; }
  async update(patch: unknown): Promise<NativeRobotSettings> {
    let updated!: NativeRobotSettings;
    const operation = this.#queue.then(async () => {
      updated = mergeNativeRobotSettings(this.#value, patch);
      await this.#persist(updated); this.#value = updated;
      for (const listener of this.#listeners) listener(this.get());
    });
    this.#queue = operation.catch(() => undefined);
    await operation; return structuredClone(updated);
  }
  async #persist(value: NativeRobotSettings): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, this.path);
  }
}
