import { randomUUID } from "node:crypto";
import {
  SafetyStateMachine,
  SafetySupervisor,
  type CancellationReason,
  type SafetyExecutionPort,
  type SafetyHealthPort,
  type SafetySnapshot,
  type SafetyStopPort,
  type Principal as CorePrincipal,
} from "@clawspine/core";
import { Service, type Context } from "@clawspine/dsh-runtime/compat";
import type { ClawSpineAgentsService } from "./agents.js";
import type { ResolvedConfig } from "./config.js";
import type { ClawSpineRuntimeService } from "./runtime.js";
import type { ClawSpineTelemetryService } from "./telemetry.js";
import { structuredSafetyVerdict } from "./verdict.js";

export type SafetyFailureKind =
  | "connect"
  | "disconnect"
  | "heartbeat"
  | "protocol"
  | "principal"
  | "model"
  | "loop"
  | "telemetry"
  | "intent";

export type SafetyNotification = {
  readonly robotId: string;
  readonly kind: SafetyFailureKind;
  readonly reason: string;
  readonly timestampMs: number;
};

interface TrackedCall {
  readonly cancel: (reason?: string) => boolean;
}

class BridgeExecutionPort implements SafetyExecutionPort {
  readonly calls = new Set<TrackedCall>();
  readonly arbitrator = {
    get activeCount() { return 0; },
    get pendingCount() { return 0; },
  };

  get activeCount(): number {
    return this.calls.size;
  }

  cancelAll(reason: CancellationReason): number {
    const calls = [...this.calls];
    for (const call of calls) {
      try {
        call.cancel(reason.message);
      } catch {
        // A disconnect rejects and drains the client pending call separately;
        // one failed transport cancellation must not prevent cancelling peers.
      }
    }
    return calls.length;
  }
}

interface RobotSafety {
  readonly state: SafetyStateMachine;
  readonly execution: BridgeExecutionPort;
  readonly supervisor: SafetySupervisor;
  readonly failures: Map<SafetyFailureKind, string>;
  activationInFlight: boolean;
  telemetryTimer: ReturnType<typeof setTimeout> | undefined;
}

type NotificationListener = (notification: SafetyNotification) => void;

/** Multi-robot facade over the framework-neutral deterministic SafetySupervisor. */
export class ClawSpineSafetyService extends Service {
  readonly _runtime: ClawSpineRuntimeService;
  readonly _agents: ClawSpineAgentsService;
  readonly _telemetry: ClawSpineTelemetryService;
  readonly _config: ResolvedConfig;
  readonly _robots = new Map<string, RobotSafety>();
  readonly _listeners = new Set<NotificationListener>();
  _disposed = false;

  constructor(
    ctx: Context,
    runtime: ClawSpineRuntimeService,
    agents: ClawSpineAgentsService,
    telemetry: ClawSpineTelemetryService,
    config: ResolvedConfig,
  ) {
    super(ctx, "clawspineSafety");
    this._runtime = runtime;
    this._agents = agents;
    this._telemetry = telemetry;
    this._config = config;
    for (const connection of runtime.list()) this.requireRobot(connection.robotId);
  }

  getSnapshot(robotId: string): SafetySnapshot {
    return this.requireRobot(robotId).supervisor.snapshot;
  }

  subscribe(listener: NotificationListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  trackRemoteCall(robotId: string, call: TrackedCall): () => void {
    const execution = this.requireRobot(robotId).execution;
    execution.calls.add(call);
    return () => execution.calls.delete(call);
  }

  /** ACTIVE is not executable until the remote runtime acknowledged recovery. */
  isActuationAllowed(robotId: string): boolean {
    const robot = this.requireRobot(robotId);
    return robot.supervisor.snapshot.state === "ACTIVE" && !robot.activationInFlight;
  }

  async enterFailStop(robotId: string, reason: string): Promise<void> {
    await this.requireRobot(robotId).supervisor.enterFailStop(reason);
  }

  async latchEmergency(robotId: string, reason: string): Promise<void> {
    await this.requireRobot(robotId).supervisor.latchEmergency(reason);
  }

  manualReset(robotId: string, reason: string): SafetySnapshot {
    const robot = this.requireRobot(robotId);
    robot.failures.clear();
    robot.activationInFlight = false;
    robot.supervisor.manualReset(reason);
    return robot.supervisor.snapshot;
  }

  runRecoveryProbe(robotId: string): Promise<SafetySnapshot> {
    return this.requireRobot(robotId).supervisor.runRecoveryProbe();
  }

  async notifyHealthFailure(
    robotId: string,
    kind: SafetyFailureKind,
    reason: string,
  ): Promise<void> {
    if (this._disposed) return;
    const robot = this.requireRobot(robotId);
    robot.failures.set(kind, reason);
    const notification: SafetyNotification = {
      robotId,
      kind,
      reason,
      timestampMs: Date.now(),
    };
    for (const listener of this._listeners) listener(notification);
    try {
      await robot.supervisor.enterFailStop(`${kind}: ${reason}`);
    } catch {
      // The state transition and cancellation are synchronous. A failed
      // independent stop transport remains a fail-stop, never an allow.
    }
  }

  markConnectionHealthy(robotId: string, pluginId?: string): void {
    const robot = this.requireRobot(robotId);
    robot.failures.delete("connect");
    robot.failures.delete("disconnect");
    robot.failures.delete("heartbeat");
    robot.failures.delete("protocol");
    if (pluginId === this._config.safeguardPluginId
      && robot.supervisor.snapshot.state === "FAIL_STOP") {
      // Once the authenticated independent stop path exists, assert it before
      // any recovery probe can eventually reopen actuation.
      void robot.supervisor.enterFailStop("trusted Safeguard connection ready; startup validation required")
        .catch(() => undefined);
    }
  }

  markAgentHealthy(robotId: string): void {
    const robot = this.requireRobot(robotId);
    robot.failures.delete("model");
    robot.failures.delete("loop");
  }

  async acceptTelemetryUpdate(robotId: string): Promise<void> {
    if (this._disposed) return;
    const robot = this.requireRobot(robotId);
    if (robot.telemetryTimer !== undefined) clearTimeout(robot.telemetryTimer);
    robot.telemetryTimer = undefined;
    const status = this._telemetry.criticalTopicStatus(
      robotId,
      this._config.topicFreshnessMs,
      this._config.topicHealthAliases,
      this._config.telemetryFreshnessMs,
    );
    if (!status.fresh) {
      await this.notifyHealthFailure(robotId, "telemetry", status.reason);
      return;
    }
    robot.failures.delete("telemetry");
    const delayMs = Math.max(1, (status.expiresInMs ?? 0) + 1);
    robot.telemetryTimer = setTimeout(() => {
      robot.telemetryTimer = undefined;
      void this.acceptTelemetryUpdate(robotId);
    }, delayMs);
    robot.telemetryTimer.unref?.();
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._listeners.clear();
    for (const robot of this._robots.values()) {
      if (robot.telemetryTimer !== undefined) clearTimeout(robot.telemetryTimer);
      robot.supervisor.dispose();
    }
    this._robots.clear();
  }

  private requireRobot(robotId: string): RobotSafety {
    const existing = this._robots.get(robotId);
    if (existing !== undefined) return existing;
    const failures = new Map<SafetyFailureKind, string>();
    const execution = new BridgeExecutionPort();
    const stop: SafetyStopPort = {
      emergencyStop: (reason) => this.callStop(robotId, this._config.failStopTool, reason),
      holdIdle: () => this.callStop(robotId, this._config.holdIdleTool, "recovery idle hold"),
    };
    const health: SafetyHealthPort = {
      probe: async (signal) => {
        const ready = this._runtime.list()
          .filter((connection) => connection.robotId === robotId)
          .every((connection) => connection.client.isReady && connection.session !== null);
        const topicStatus = this._telemetry.criticalTopicStatus(
          robotId,
          this._config.topicFreshnessMs,
          this._config.topicHealthAliases,
          this._config.telemetryFreshnessMs,
        );
        const topicsFresh = topicStatus.fresh;
        if (!ready || !topicsFresh) {
          return {
            healthy: false,
            topicsFresh,
            reason: !ready
              ? "one or more trusted Protocol v2 sessions are unavailable"
              : topicStatus.reason,
          };
        }
        const audit = await this.runStructuredHealthAudit(robotId, signal);
        if (audit.healthy) {
          // A successful structured Safeguard terminal run proves the current
          // provider and loop path, and clears a transient intent failure.
          failures.delete("model");
          failures.delete("loop");
          failures.delete("intent");
        }
        if (audit.healthy && failures.size === 0
          && robot.supervisor.snapshot.state === "BOOTING"
          && robot.supervisor.snapshot.consecutiveHealthyProbes >= 4) {
          // The fifth boot probe does not report healthy until the protected
          // Safeguard connection has moved the remote runtime to ACTIVE. This
          // closes the local-ACTIVE/remote-BOOTING actuation window.
          try {
            await this.callStop(robotId, this._config.recoveryTool, "boot validation complete");
          } catch (error) {
            const reason = `remote boot activation failed: ${errorMessage(error)}`;
            await robot.supervisor.enterFailStop(reason).catch(() => undefined);
            return {
              healthy: false,
              topicsFresh,
              reason,
            };
          }
        }
        return {
          healthy: audit.healthy && failures.size === 0,
          topicsFresh,
          ...(!audit.healthy
            ? { reason: audit.reason }
            : failures.size > 0
              ? { reason: [...failures.values()].join("; ") }
              : {}),
        };
      },
    };
    const state = new SafetyStateMachine({
      initialState: "BOOTING",
      initialReason: "startup safety validation pending",
    });
    let robot!: RobotSafety;
    const supervisor = new SafetySupervisor({
      state,
      execution,
      stop,
      health,
      onError: () => undefined,
      onTransition: (transition) => {
        if (transition.current.state !== "ACTIVE") robot.activationInFlight = false;
        if (transition.previous.state === "RECOVERING"
          && transition.current.state === "ACTIVE"
          && !robot.activationInFlight) {
          // Core completes the deterministic idle hold synchronously. Keep
          // the public actuation gate closed until the remote runtime acks.
          robot.activationInFlight = true;
          void this.callStop(robotId, this._config.recoveryTool, "local safety recovery complete")
            .then(() => {
              if (supervisor.snapshot.state === "ACTIVE") robot.activationInFlight = false;
            })
            .catch(async (error: unknown) => {
              if (supervisor.snapshot.state === "ACTIVE") {
                await supervisor.enterFailStop(`remote recovery failed: ${errorMessage(error)}`).catch(() => undefined);
              }
            })
            .finally(() => {
              if (supervisor.snapshot.state !== "ACTIVE") robot.activationInFlight = false;
            });
        }
      },
    });
    robot = {
      state,
      execution,
      failures,
      supervisor,
      activationInFlight: false,
      telemetryTimer: undefined,
    };
    this._robots.set(robotId, robot);
    return robot;
  }

  private async runStructuredHealthAudit(
    robotId: string,
    parentSignal: AbortSignal,
  ): Promise<{ readonly healthy: boolean; readonly reason?: string }> {
    const connection = this._runtime.get(robotId, this._config.safeguardPluginId);
    if (connection === undefined || connection.session === null || !connection.client.isReady) {
      return { healthy: false, reason: "Safeguard Protocol v2 session is unavailable" };
    }
    if (this._agents.get(robotId, this._config.safeguardPluginId) === undefined) {
      return { healthy: false, reason: "Safeguard Agent loop is unavailable" };
    }
    const auditId = `recovery:${randomUUID()}`;
    const deadlineMs = Date.now() + this._config.intentDeadlineMs;
    const controller = new AbortController();
    const abort = (): void => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) abort();
    else parentSignal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("structured Safeguard health audit timed out")),
      this._config.intentDeadlineMs,
    );
    timer.unref?.();
    try {
      const spec = this._agents.pluginSpec(this._config.safeguardPluginId);
      const result = await this._agents.dispatch(
        robotId,
        this._config.safeguardPluginId,
        {
          commandId: `safety-probe:${auditId}`,
          runId: auditId,
          robotId,
          principal: protocolPrincipal(connection),
          toolName: "read_safety_sensors",
          args: {
            auditId,
            mode: "recovery-health-probe",
            readOnly: true,
          },
          deadlineMs,
          sourceAgentId: "clawspine-safety",
          sourceSessionId: connection.session.sessionId,
          priorityTier: spec.priorityTier,
        },
        { signal: controller.signal },
      );
      if (Date.now() >= deadlineMs) throw new Error("structured Safeguard health audit was late");
      if (result.status !== "succeeded") {
        throw new Error(`Safeguard health audit returned ${result.status}`);
      }
      const verdict = structuredSafetyVerdict(result.canonicalJson, auditId);
      return verdict.verdict === "allow"
        ? { healthy: true }
        : { healthy: false, reason: `Safeguard recovery verdict was ${verdict.verdict}: ${verdict.reason}` };
    } catch (error) {
      return { healthy: false, reason: `structured Safeguard health audit failed: ${errorMessage(error)}` };
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", abort);
      if (!controller.signal.aborted) controller.abort(new Error("structured health audit complete"));
    }
  }

  private async callStop(robotId: string, toolName: string, reason: string): Promise<void> {
    const connection = this._runtime.forRobot(robotId, this._config.safeguardPluginId);
    if (connection === undefined || !connection.client.isReady || connection.session === null) {
      throw new Error(`no ready deterministic stop path for robot ${robotId}`);
    }
    const id = randomUUID();
    const handle = connection.client.startCall(toolName, { reason }, {
      commandId: `safety-stop:${id}`,
      runId: `safety-stop:${id}`,
      robotId,
      timeoutMs: Math.min(this._config.toolTimeoutMs, 1_000),
    });
    // Activation/resume is a state-opening control and must be cancellable by
    // any newer fail-stop. Independent stop/idle calls themselves must never
    // be cancelled by the transition they are establishing.
    let tracked: TrackedCall | undefined;
    if (toolName === this._config.recoveryTool) {
      let cancellationSent = false;
      tracked = {
        cancel: (cancelReason) => {
          if (cancellationSent) return false;
          cancellationSent = true;
          try { return handle.cancel(cancelReason); } catch { return false; }
        },
      };
      this.requireRobot(robotId).execution.calls.add(tracked);
    }
    try {
      // A cancel remains pending until the remote terminal result or absolute
      // timeout; adapter-client owns correlation and disconnect cleanup.
      await handle.result;
    } finally {
      if (tracked !== undefined) this.requireRobot(robotId).execution.calls.delete(tracked);
    }
  }
}

function protocolPrincipal(connection: NonNullable<ReturnType<ClawSpineRuntimeService["get"]>>): CorePrincipal {
  const principal = connection.session?.principal;
  if (principal === undefined) throw new Error("Protocol v2 session principal is unavailable");
  return {
    id: principal.principal_id,
    kind: "agent",
    roles: [...principal.roles],
    ...(principal.attributes === undefined ? {} : { attributes: structuredClone(principal.attributes) }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
