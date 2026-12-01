import { currentSession } from "./current-session.js";
import type { ClawSpineClientContext, SessionId } from "@clawspine/dsh-runtime/compat/ui-client";
import type { RobotViewDirectory } from "../types.js";
import { robotConnected, type RobotDirectorySource } from "./robot-directory.js";

/** Presentation only: an existing native Session and a telemetry robot, not an HR identity. */
export interface NativeSessionViewTarget {
  readonly sessionId: string;
  readonly robotId: string;
}

export function parseNativeSessionFragment(fragment: string): NativeSessionViewTarget | undefined | null {
  if (fragment.length > 2_048) return null;
  const params = new URLSearchParams(fragment.startsWith("#") ? fragment.slice(1) : fragment);
  if (!params.has("clawspine-session")) return undefined;
  const sessionId = params.get("clawspine-session"), robotId = params.get("clawspine-robot");
  if (params.getAll("clawspine-session").length !== 1 || params.getAll("clawspine-robot").length !== 1
    || params.has("clawspine-agent") || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId ?? "")
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(robotId ?? "")) return null;
  return { sessionId: sessionId!, robotId: robotId! };
}

/** Use only DSH's real list/open API. Never create a Session, turn, roster or authority. */
export function installNativeSessionAutoOpen(ctx: ClawSpineClientContext, target: NativeSessionViewTarget): () => void {
  let settled = false;
  const reconcile = (): void => {
    if (settled) return;
    const sessions = ctx.sessions.list.getSnapshot();
    if (sessions.phase !== "ready") return;
    if (currentSession(sessions) !== undefined) { settled = true; return; }
    if (sessions.byId[target.sessionId as SessionId] === undefined) return;
    try {
      settled = true;
      ctx.uiWorkspace.openSession(target.sessionId as SessionId);
    } catch { settled = false; }
  };
  const dispose = ctx.sessions.list.subscribe(reconcile);
  reconcile();
  return () => { settled = true; dispose(); };
}

/** Explicit recording/deep links still override Host defaults; no guessed Session id. */
export function nativeSessionTargets(
  directory: RobotViewDirectory,
  explicit?: NativeSessionViewTarget | null,
): readonly NativeSessionViewTarget[] {
  if (explicit === null) return [];
  return explicit === undefined ? directory.nativeSessions ?? [] : [explicit];
}

export interface NativeEntryMemory {
  read(): string | undefined;
  write(sessionId: string): void;
}

const browserEntryMemory: NativeEntryMemory = {
  read() {
    try { return globalThis.sessionStorage?.getItem("clawspine.native-entry.bootstrapped") ?? undefined; }
    catch { return undefined; }
  },
  write(sessionId) {
    try { globalThis.sessionStorage?.setItem("clawspine.native-entry.bootstrapped", sessionId); } catch {}
  },
};

/** Root entry joins the independently synchronized platform and native Session lists. */
export function installNativeRobotAutoOpen(
  ctx: ClawSpineClientContext,
  robots: RobotDirectorySource,
  explicit?: NativeSessionViewTarget | null,
  memory: NativeEntryMemory = browserEntryMemory,
): () => void {
  let settled = false;
  const reconcile = (): void => {
    if (settled) return;
    const sessions = ctx.sessions.list.getSnapshot();
    const directory = robots.getSnapshot();
    const targets = nativeSessionTargets(directory, explicit);
    const defaultTarget = targets[0];
    // Respect native restored selection, manual navigation and New Session
    // after the one initial bootstrap. Reconnect never resets this latch.
    if (currentSession(sessions) !== undefined) {
      if (defaultTarget) memory.write(defaultTarget.sessionId);
      settled = true;
      return;
    }
    if (sessions.phase !== "ready") return;
    // Native DSH restores actual selection itself. Remember only that this
    // tab already bootstrapped, so refreshing an intentional New Session does
    // not recreate a selection. A new launcher UUID is a fresh entry.
    if (defaultTarget && memory.read() === defaultTarget.sessionId) { settled = true; return; }
    const target = targets.find((binding) =>
      robotConnected(directory, binding.robotId)
      && sessions.byId[binding.sessionId as SessionId] !== undefined);
    if (!target) return;
    try {
      settled = true;
      ctx.uiWorkspace.openSession(target.sessionId as SessionId);
      memory.write(target.sessionId);
    } catch { settled = false; }
  };
  const disposeSessions = ctx.sessions.list.subscribe(reconcile);
  const disposeRobots = robots.subscribe(reconcile);
  reconcile();
  return () => { settled = true; disposeRobots(); disposeSessions(); };
}
