import type { MissionDomainStore } from "@clawspine/core";
import {
  Schema,
  type Context,
} from "@clawspine/dsh-runtime/compat";

import { AtomicJsonMissionStore } from "./store.js";

export * from "./store.js";

export const name = "clawspine-mission-store-json";

export interface Config {
  /** Absolute snapshot path. Omit to keep this plugin dormant with no filesystem writes. */
  path?: string;
  completedRetention?: number;
  maxSnapshotBytes?: number;
}

export const Config: Schema<Config> = Schema.object({
  path: Schema.string(),
  completedRetention: Schema.number().min(1).step(1).default(1_000),
  maxSnapshotBytes: Schema.number().min(1).step(1).default(16 * 1024 * 1024),
}) as Schema<Config>;

declare module "@clawspine/dsh-runtime/compat" {
  interface ClawSpineCordisContextServices {
    clawspineMissionStore?: MissionDomainStore;
  }
}

/**
 * Cordis composition seam. An omitted path is intentionally inert: enabling
 * mission-agent without a durable provider remains a fail-closed deployment error.
 */
export function apply(ctx: Context, config: Config = {}): (() => void) | undefined {
  if (config.path === undefined) return undefined;
  const store = new AtomicJsonMissionStore({
    path: config.path,
    ...(config.completedRetention === undefined
      ? {}
      : { completedRetention: config.completedRetention }),
    ...(config.maxSnapshotBytes === undefined
      ? {}
      : { maxSnapshotBytes: config.maxSnapshotBytes }),
  });
  return ctx.provide("clawspineMissionStore", store);
}
