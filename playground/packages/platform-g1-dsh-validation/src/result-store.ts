import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ClawSpineTelemetrySnapshot,
} from "@clawspine/dsh-runtime";
import type { NavigationCommand } from "./scripted-adapter.js";

export const VALIDATION_RESULT_PROTOCOL = "clawspine.navigation-validation.result.v1";

export interface ValidationOperatorIdentity {
  readonly pluginId: "validation-operator";
  readonly preset: "clawspine-validation-operator";
  readonly sessionId: string;
}

export interface ValidationMediaUrls {
  readonly rgb?: string;
  readonly depth?: string;
}

export interface NavigationValidationResult {
  readonly protocol: typeof VALIDATION_RESULT_PROTOCOL;
  readonly ok: boolean;
  readonly status: "arrived" | "blocked" | "failed" | "bootstrap-failed";
  readonly completedAtMs: number;
  readonly robotId: string;
  readonly operator: ValidationOperatorIdentity;
  readonly request?: Readonly<NavigationCommand & {
    readonly commandId: string;
    readonly runId: string;
    readonly commandText: string;
  }>;
  readonly navigation?: Readonly<{
    readonly eventType: string;
    readonly executionStatus: string;
    readonly canonical?: unknown;
    readonly reason?: string;
  }>;
  readonly telemetry?: ClawSpineTelemetrySnapshot;
  readonly mediaUrls: ValidationMediaUrls;
  readonly error?: string;
}

/** Atomic replacement with file and directory fsync; readers see old or complete JSON. */
export async function writeValidationResult(
  path: string,
  result: NavigationValidationResult,
): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, `.${randomUUID()}.clawspine-validation.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(result, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    const directory = await open(parent, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function mediaUrlsFromTelemetry(
  telemetry: ClawSpineTelemetrySnapshot | undefined,
): ValidationMediaUrls {
  const media = telemetry?.state.media;
  if (media === null || typeof media !== "object" || Array.isArray(media)) return Object.freeze({});
  return Object.freeze({
    ...mediaUrl(media.rgb, "rgb"),
    ...mediaUrl(media.depth, "depth"),
  });
}

function mediaUrl(value: unknown, key: "rgb" | "depth"): Partial<ValidationMediaUrls> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const url = (value as { url?: unknown }).url;
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return {};
  return { [key]: url };
}
