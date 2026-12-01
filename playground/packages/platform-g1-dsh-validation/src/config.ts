import { Schema } from "@clawspine/dsh-runtime/compat";

export interface Config {
  /** Runs one command after G1 reaches ACTIVE. Manual Web followups always remain available. */
  readonly autorun?: boolean;
  readonly robotId?: string;
  readonly resultPath?: string;
  readonly x?: number;
  readonly y?: number;
  /** Relative turn in degrees. */
  readonly turn?: number;
  readonly deadlineMs?: number;
  readonly startupTimeoutMs?: number;
  readonly sensorRefreshMs?: number;
  /** Explicit portable smoke only. False means real rclnodejs + external watchdog. */
  readonly useFakePlatform?: boolean;
}

export interface ResolvedConfig {
  readonly autorun: boolean;
  readonly robotId: string;
  readonly resultPath: string;
  readonly x: number;
  readonly y: number;
  readonly turn: number;
  readonly deadlineMs: number;
  readonly startupTimeoutMs: number;
  readonly sensorRefreshMs: number;
  readonly useFakePlatform: boolean;
}

export const DEFAULT_RESULT_PATH = "/tmp/clawspine-navigation-validation-result.json";

export const ConfigSchema: Schema<Config> = Schema.object({
  autorun: Schema.boolean().default(true),
  robotId: Schema.string().default("g1-unit-01"),
  resultPath: Schema.string().default(DEFAULT_RESULT_PATH),
  x: Schema.number().min(-2).max(2).default(0.25),
  y: Schema.number().min(-2).max(2).default(0),
  turn: Schema.number().min(-180).max(180).default(15),
  deadlineMs: Schema.number().min(1_000).max(120_000).step(1).default(30_000),
  startupTimeoutMs: Schema.number().min(1_000).max(120_000).step(1).default(20_000),
  sensorRefreshMs: Schema.number().min(10).max(200).step(1).default(50),
  useFakePlatform: Schema.boolean().default(false),
}) as Schema<Config>;

export function resolveConfig(input: Config = {}): ResolvedConfig {
  const resolved: ResolvedConfig = Object.freeze({
    autorun: input.autorun ?? true,
    robotId: requiredString(input.robotId ?? "g1-unit-01", "robotId"),
    resultPath: absolutePath(input.resultPath ?? DEFAULT_RESULT_PATH),
    x: boundedFinite(input.x ?? 0.25, -2, 2, "x"),
    y: boundedFinite(input.y ?? 0, -2, 2, "y"),
    turn: boundedFinite(input.turn ?? 15, -180, 180, "turn"),
    deadlineMs: boundedInteger(input.deadlineMs ?? 30_000, 1_000, 120_000, "deadlineMs"),
    startupTimeoutMs: boundedInteger(
      input.startupTimeoutMs ?? 20_000,
      1_000,
      120_000,
      "startupTimeoutMs",
    ),
    sensorRefreshMs: boundedInteger(input.sensorRefreshMs ?? 50, 10, 200, "sensorRefreshMs"),
    useFakePlatform: input.useFakePlatform ?? false,
  });
  return resolved;
}

function requiredString(value: string, name: string): string {
  if (value.trim() === "") throw new TypeError(`${name} must be non-empty`);
  return value;
}

function absolutePath(value: string): string {
  requiredString(value, "resultPath");
  if (!value.startsWith("/")) throw new TypeError("resultPath must be absolute");
  return value;
}

function boundedFinite(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function boundedInteger(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}
