import { randomUUID } from "node:crypto";
import {
  BoundedEventQueue,
  PrincipalAclGuard,
  SafetyStateMachine,
  SafetySupervisor,
  ToolExecutionService,
  type Invocation,
  type JsonObject,
  type JsonValue,
  type Principal,
  type RobotEvent,
  type SafetyHealthPort,
  type ToolDescriptor,
  type ToolExecutionGuard,
  type ToolExecutionResult,
} from "@clawspine/core";
import type {
  AttachmentStore,
  Context,
  ToolDefinition as DshToolDefinition,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { Service } from "@clawspine/dsh-runtime/compat";
import {
  type ClawSpineDomainToolsPort,
  type DshToolCapabilityDescriptor,
  stableAgentSessionId,
  type ClawSpineMediaHost,
  POINT_CLOUD_MEDIA_TYPE,
  type ClawSpineRobotModelHost,
  type PublishedRobotMedia,
  type RegisteredRobotModel,
  type RobotMediaProvider,
} from "@clawspine/dsh-runtime";
import {
  createProductionG1Platform,
  G1Platform,
  PointCloudUnavailableError,
  type G1TopicHealthSnapshot,
  type PointCloudFrame,
} from "@clawspine/platform-g1";
import {
  Config as ConfigSchema,
  resolveConfig,
  type Config as PluginConfig,
  type PrincipalConfig,
  type ResolvedConfig,
} from "./config.js";
import {
  attachG1Image,
  renderG1DshToolValue,
  type G1LiveImage,
  type G1DshToolValue,
} from "./image-attachments.js";
import {
  physicalAllowlist,
  resolveRoutes,
  type G1DshToolName,
  type ResolvedG1DshRoute,
} from "./routes.js";
import {
  AsyncSafetyIntentAuditGuard,
  DshSupervisorSafetyAuditPort,
  FailClosedSafetyAuditPort,
  SafetyAuditError,
  type DshSafetySupervisorPort,
  type SafetyAuditPort,
} from "./safety-audit.js";
import {
  SafetyHrLivenessGuard,
} from "./safety-hr-liveness.js";
import {
  SafetyIntentKernelGuard,
  UnimplementedSafetyIntentKernel,
  type SafetyIntentKernelPort,
} from "./safety-intent-kernel.js";
import { G1TelemetryService } from "./telemetry.js";

export * from "./config.js";
export * from "./image-attachments.js";
export * from "./routes.js";
export * from "./safety-audit.js";
export * from "./safety-hr-liveness.js";
export * from "./safety-intent-kernel.js";
export * from "./telemetry.js";

export const name = "clawspine-platform-g1-dsh";
export const Config = ConfigSchema;

const DOMAIN_REQUEST_EVENTS = new Set([
  "mission.requested",
  "maintenance.requested",
  "navigation.requested",
  "vision.requested",
]);

export interface G1PlatformFactory {
  create(config: Readonly<{
    mode: ResolvedConfig["mode"];
    nodeName: string;
    watchdogSocketPath: string;
    watchdogOwnerId?: string;
    controller?: ResolvedConfig["controller"];
    sonicBaseHeightM?: number;
    sonicLocomotionMode?: ResolvedConfig["sonicLocomotionMode"];
  }>): G1Platform;
}

export interface G1DshCompositionOptions {
  readonly now?: () => number;
  readonly autoScheduleSafety?: boolean;
  readonly activeHealthMonitor?: boolean;
  readonly onError?: (error: unknown) => void;
  readonly safetyIntentKernel?: SafetyIntentKernelPort;
}

interface DshAgentCapabilitySpec {
  readonly toolAllowlist: readonly string[];
  readonly requiredModalities: readonly string[];
  readonly subscriptions: readonly string[];
}

interface DshRuntimeCapabilityPort {
  registerTool(
    definition: DshToolDefinition,
    descriptor: DshToolCapabilityDescriptor,
  ): () => void;
  readonly agentPlugins: {
    get(pluginId: string): DshAgentCapabilitySpec | undefined;
  };
  readonly supervisor: DshSafetySupervisorPort & {
    open(options: Readonly<{
      robotId: string;
      pluginId: string;
      mode: "create" | "resume" | "restore-or-create";
      signal?: AbortSignal;
    }>): Promise<{ readonly sessionId: string }>;
    followup(
      robotId: string,
      pluginId: string,
      input: { readonly content: readonly [{ readonly type: "text"; readonly text: string }] },
    ): void;
    steer(
      robotId: string,
      pluginId: string,
      input: { readonly content: readonly [{ readonly type: "text"; readonly text: string }] },
    ): void;
    whenIdle(robotId: string, pluginId: string): Promise<void>;
    disposeAgent(robotId: string, pluginId: string): Promise<void>;
  };
}

interface LiveMediaTelemetry extends PublishedRobotMedia {
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
}

interface LivePointCloudTelemetry extends PublishedRobotMedia {
  readonly capturedAtMs: number;
  readonly pointCount: number;
  readonly hasColor: boolean;
  readonly stride: number;
  readonly frame: string;
  readonly intrinsicsRescaled: boolean;
}

interface DomainRequestQueue {
  readonly targetPluginId: string;
  readonly pending: RobotEvent[];
  active: RobotEvent | undefined;
  running: boolean;
  enqueued: number;
  completed: number;
  coalesced: number;
  dropped: number;
}

declare module "@clawspine/dsh-runtime/compat" {
  interface ClawSpineCordisContextServices {
    clawspineG1: G1DshPlugin;
    /** Optional deployment/test factory. Production falls back to rclnodejs. */
    clawspineG1PlatformFactory?: G1PlatformFactory;
    /** Optional test/deployment override; absent runtime capability fails closed. */
    clawspineG1SafetyAuditPort?: SafetyAuditPort;
    /** Future trained execution-intent kernel; absent means an explicit no-op placeholder. */
    clawspineG1SafetyIntentKernel?: SafetyIntentKernelPort;
  }
}

interface AgentPolicy {
  readonly config: PrincipalConfig;
  readonly agentId: string;
  readonly principal: Principal;
  readonly semanticTools: ReadonlySet<string>;
}

const OUTPUT_SCHEMA: DshToolDefinition["output"]["schema"] = {
  type: "object",
  properties: {
    canonical: {},
    image: { type: "object", additionalProperties: true },
    rawMedia: { type: "object", additionalProperties: true },
  },
  required: ["canonical"],
  additionalProperties: false,
};

/**
 * Cordis composition root for one G1 robot.
 *
 * It owns exactly one Core safety machine, supervisor, ACL guard, arbitrator
 * (inside ToolExecutionService), platform, and set of DSH tool registrations.
 */
export default class G1DshPlugin extends Service {
  static inject = ["clawspineDsh", "tools", "attachments"];
  static Config = ConfigSchema;

  readonly config: ResolvedConfig;
  readonly platform: G1Platform;
  readonly safetyState: SafetyStateMachine;
  readonly safetySupervisor: SafetySupervisor;
  readonly execution: ToolExecutionService;
  readonly acl: PrincipalAclGuard;
  readonly events: BoundedEventQueue;
  readonly health: SafetyHealthPort;
  readonly safetyAudit: SafetyAuditPort;
  readonly safetyIntentKernel: SafetyIntentKernelPort;
  readonly telemetry: G1TelemetryService;

  readonly #ctx: Context;
  readonly #attachments: AttachmentStore;
  readonly #dshRuntime: DshRuntimeCapabilityPort;
  readonly #now: () => number;
  readonly #policies = new Map<string, AgentPolicy>();
  readonly #routes: readonly ResolvedG1DshRoute[];
  readonly #dshDisposers: Array<() => void> = [];
  readonly #activeHealthMonitor: boolean;
  readonly #onError: ((error: unknown) => void) | undefined;
  #healthTimer: ReturnType<typeof setInterval> | undefined;
  #healthCheck: Promise<void> | undefined;
  readonly #eventController = new AbortController();
  #eventPump: Promise<void> | undefined;
  #domainTools: ClawSpineDomainToolsPort | undefined;
  #domainProviderController: AbortController | undefined;
  readonly #domainQueues = new Map<string, DomainRequestQueue>();
  readonly #domainWorkers = new Set<Promise<void>>();
  readonly #openedAgentPlugins: string[] = [];
  #telemetryDisposer: (() => void | Promise<void>) | undefined;
  #mediaProvider: RobotMediaProvider | undefined;
  readonly #liveMedia = new Map<"rgb" | "depth", LiveMediaTelemetry>();
  #mediaRenewTimer: ReturnType<typeof setTimeout> | undefined;
  #robotModel: RegisteredRobotModel | undefined;
  #pointCloudTimer: ReturnType<typeof setInterval> | undefined;
  #pointCloudMedia: LivePointCloudTelemetry | undefined;
  #pointCloudReason: string | undefined;
  readonly #agentEventDispatchers = new Map<string, Readonly<{
    queue: BoundedEventQueue;
    pump: Promise<void>;
  }>>();
  #lastSafetyHeartbeatAtMs: number | undefined;
  #bootSafetyCanaryCompleted = false;
  #safetyCanaryStartedAtMs: number | undefined;
  #fallLatched = false;
  #startPromise: Promise<void> | undefined;
  #startFailed = false;
  #startFailure: unknown;
  #started = false;
  #disposed = false;

  constructor(ctx: Context, input: PluginConfig = {}, options: G1DshCompositionOptions = {}) {
    super(ctx, "clawspineG1");
    this.#ctx = ctx;
    this.config = resolveConfig(input);
    this.#attachments = ctx.attachments;
    this.#dshRuntime = ctx.get("clawspineDsh") as DshRuntimeCapabilityPort;
    this.#now = options.now ?? Date.now;
    this.#activeHealthMonitor = options.activeHealthMonitor ?? true;
    this.#onError = options.onError;
    const factory = ctx.get("clawspineG1PlatformFactory") as G1PlatformFactory | undefined;
    this.platform = (factory ?? productionG1PlatformFactory).create({
      mode: this.config.mode,
      nodeName: this.config.nodeName,
      watchdogSocketPath: this.config.watchdogSocketPath,
      controller: this.config.controller,
      sonicBaseHeightM: this.config.sonicBaseHeightM,
      sonicLocomotionMode: this.config.sonicLocomotionMode,
      ...(this.config.watchdogOwnerId === undefined
        ? {}
        : { watchdogOwnerId: this.config.watchdogOwnerId }),
    });
    const descriptors = new Map<string, ToolDescriptor>(
      this.platform.tools.map(({ descriptor }) => [descriptor.name, descriptor]),
    );
    this.#routes = resolveRoutes(descriptors);
    this.#configurePolicies(this.config.principals);
    this.acl = new PrincipalAclGuard({
      trustedPrincipals: [...this.#policies.values()].map(({ principal }) => ({
        id: principal.id,
        kind: principal.kind,
        roles: principal.roles,
      })),
      grants: [...this.#policies.values()].map(({ config, principal }) => ({
        principalIds: [principal.id],
        robotIds: [this.platform.profile.robotId],
        toolNames: physicalAllowlist(config.toolAllowlist),
        classifications: config.classifications,
      })),
    });
    const injectedAudit = ctx.get("clawspineG1SafetyAuditPort") as SafetyAuditPort | undefined;
    this.safetyAudit = injectedAudit ?? (
      this.config.safetyAgentPluginId === undefined
        ? new FailClosedSafetyAuditPort()
        : new DshSupervisorSafetyAuditPort(
          this.#dshRuntime.supervisor,
          this.platform.profile.robotId,
          this.config.safetyAgentPluginId,
          this.#now,
          this.config.safetyReviewTimeoutMs,
        )
    );
    this.safetyIntentKernel = options.safetyIntentKernel
      ?? (ctx.get("clawspineG1SafetyIntentKernel") as SafetyIntentKernelPort | undefined)
      ?? new UnimplementedSafetyIntentKernel();
    this.safetyState = new SafetyStateMachine({ now: this.#now });
    this.events = new BoundedEventQueue(this.config.eventQueueCapacity);
    const deterministicSafetyGuard: ToolExecutionGuard = {
      name: "g1-deterministic-safety",
      evaluate: async (_invocation, tool) => {
        if (tool.classification !== "actuate") return { allowed: true };
        const topics = this.platform.topicHealthSnapshot();
        if (!topics.healthy) {
          const reason = topicHealthReason(topics, this.#started);
          await this.#enterFailStop(reason);
          return { allowed: false, reason };
        }
        const fall = this.#fallObservation();
        if (fall !== undefined) {
          await this.#latchFall(fall);
          return { allowed: false, reason: fall.reason };
        }
        return { allowed: true };
      },
    };
    const safetyHrLivenessGuard = new SafetyHrLivenessGuard(
      () => this.#lastSafetyHeartbeatAtMs,
      () => this.#safetyCanaryStartedAtMs,
      this.config.safetyHrLivenessTimeoutMs,
      {
        failStop: (reason) => this.#enterFailStop(reason),
      },
      this.#now,
    );
    const safetyIntentKernelGuard = new SafetyIntentKernelGuard(this.safetyIntentKernel, {
      failStop: (reason) => this.#enterFailStop(reason),
    });
    const asynchronousSafetyIntentGuard = new AsyncSafetyIntentAuditGuard(
      this.safetyAudit,
      {
        failStop: (reason) => this.#enterFailStop(reason),
        latchEmergency: (reason) => this.safetySupervisor.latchEmergency(reason),
      },
      () => this.#structuredSafetyEvidence(),
      this.#now,
      (error) => this.#reportError(error),
      () => { this.#lastSafetyHeartbeatAtMs = this.#now(); },
      this.config.safetyReviewTimeoutMs,
    );
    this.execution = new ToolExecutionService({
      safety: this.safetyState,
      guards: [
        this.acl,
        deterministicSafetyGuard,
        safetyHrLivenessGuard,
        safetyIntentKernelGuard,
        asynchronousSafetyIntentGuard,
      ],
      eventQueue: this.events,
      completedCommandCapacity: this.config.completedCommandCapacity,
      now: this.#now,
    });
    this.health = {
      probe: async (signal) => {
        signal.throwIfAborted();
        const snapshot = this.platform.topicHealthSnapshot();
        if (!this.#started || !snapshot.healthy) {
          return {
            healthy: false,
            topicsFresh: snapshot.healthy,
            reason: topicHealthReason(snapshot, this.#started),
          };
        }
        const safeguard = await this.#probeSafetyHrHealth(signal);
        const healthy = safeguard.healthy;
        return {
          healthy,
          topicsFresh: snapshot.healthy,
          ...(healthy ? {} : {
            reason: !snapshot.healthy || !this.#started
              ? topicHealthReason(snapshot, this.#started)
              : safeguard.reason,
          }),
        };
      },
    };
    this.safetySupervisor = new SafetySupervisor({
      state: this.safetyState,
      execution: this.execution,
      health: this.health,
      stop: {
        emergencyStop: (reason) => this.#independentZeroAndStand(reason),
        holdIdle: () => this.#independentZeroAndStand("Safety recovery idle hold"),
      },
      autoSchedule: options.autoScheduleSafety ?? true,
      onError: (error) => this.#reportError(error),
    });
    this.telemetry = new G1TelemetryService(
      this.platform.profile.robotId,
      () => this.#telemetryProjection(),
      this.#now,
    );

    // Robot View is optional and owns the HTTP boundary.  This composition
    // only sees its structural host service; no dsh-ui import or storage/path
    // identity crosses back into the platform package.
    ctx.inject(["clawspineMedia"], (mediaCtx) => {
      const candidate: unknown = mediaCtx.get("clawspineMedia");
      if (!isClawSpineMediaHost(candidate)) return;
      let provider: RobotMediaProvider;
      try {
        provider = candidate.registerProvider(
          `platform-g1-dsh:${this.platform.profile.robotId}`,
        );
      } catch (error) {
        this.#reportError(error);
        return;
      }
      this.#mediaProvider = provider;
      return () => {
        if (this.#mediaProvider === provider) {
          this.#clearMediaRenewTimer();
          this.#mediaProvider = undefined;
          this.#liveMedia.clear();
          this.telemetry.refresh();
        }
        provider.dispose();
      };
    });

    // The robot description document is platform-owned truth. The UI host only
    // learns a directory to serve read-only; it never learns a joint name.
    ctx.inject(["clawspineRobotModel"], (modelCtx) => {
      const root = this.config.robotModelAssetRoot;
      if (root === undefined) return;
      const candidate: unknown = modelCtx.get("clawspineRobotModel");
      if (!isClawSpineRobotModelHost(candidate)) return;
      let registration: RegisteredRobotModel | undefined;
      let active = true;
      void candidate.registerProvider({
        providerId: `g1:${this.platform.profile.robotId}`,
        rootDir: root,
        entryFile: this.config.robotModelEntry,
      }).then((model) => {
        if (!active) {
          model.dispose();
          return;
        }
        registration = model;
        this.#robotModel = model;
        this.telemetry.refresh();
      }).catch((error: unknown) => {
        // A missing or unreadable model directory must never fail robot
        // startup; the Robot View reports the absent model instead.
        this.#reportError(error);
      });
      return () => {
        active = false;
        if (this.#robotModel === registration) {
          this.#robotModel = undefined;
          this.telemetry.refresh();
        }
        registration?.dispose();
      };
    });

    // Domain request events require a real Supervisor terminal run. Never send
    // them as an uncorrelated followup, which would make terminal tools late.
    ctx.inject(["clawspineDomainTools"], (domainCtx) => {
      const candidate: unknown = domainCtx.get("clawspineDomainTools");
      if (!isClawSpineDomainToolsPort(candidate)) return;
      const controller = new AbortController();
      this.#domainTools = candidate;
      this.#domainProviderController = controller;
      return () => {
        if (this.#domainTools !== candidate) return;
        this.#domainTools = undefined;
        this.#domainProviderController = undefined;
        controller.abort(new Error("ClawSpine domain-tools provider unloaded"));
        for (const queue of this.#domainQueues.values()) {
          queue.dropped += queue.pending.length;
          queue.pending.length = 0;
        }
        this.telemetry.refresh();
      };
    });

    ctx.effect(async () => {
      await this.start();
      return () => this.dispose();
    }, "clawspine-platform-g1-dsh-lifecycle");
  }

  readonly topicHealthSnapshot = (): G1TopicHealthSnapshot =>
    this.platform.topicHealthSnapshot();

  readonly start = (): Promise<void> => {
    if (this.#startFailed) return Promise.reject(this.#startFailure);
    if (this.#disposed) throw new Error("G1 DSH plugin is disposed");
    if (this.#started) return Promise.resolve();
    if (this.#startPromise !== undefined) return this.#startPromise;
    const operation = this.#start().finally(() => {
      if (this.#startPromise === operation) this.#startPromise = undefined;
    });
    this.#startPromise = operation;
    return operation;
  };

  async #start(): Promise<void> {
    try {
      await this.platform.start();
      for (const handler of this.platform.tools) this.execution.register(handler);
      for (const route of this.#routes) {
        const definition = this.#definition(route);
        this.#dshDisposers.push(this.#dshRuntime.registerTool(definition, {
          name: route.name,
          classification: route.classification,
          exclusiveResources: route.exclusiveResources,
        }));
      }
      this.#telemetryDisposer = this.#ctx.provide("clawspineTelemetry", this.telemetry);
      for (const agent of this.config.agents) {
        await this.#dshRuntime.supervisor.open({
          robotId: this.platform.profile.robotId,
          pluginId: agent.pluginId,
          mode: agent.mode,
        });
        this.#openedAgentPlugins.push(agent.pluginId);
        const queue = new BoundedEventQueue(this.config.eventQueueCapacity);
        this.#agentEventDispatchers.set(agent.pluginId, {
          queue,
          pump: this.#pumpAgentEvents(agent.pluginId, queue).catch((error) => {
            if (!this.#eventController.signal.aborted) this.#reportError(error);
          }),
        });
      }
      this.#started = true;
      this.telemetry.refresh();
      this.#startEventPump();
      this.#startPointCloudPublisher();
      if (this.#activeHealthMonitor) this.#startActiveHealthMonitor();
    } catch (error) {
      // G1Platform.close() is terminal. Preserve the first startup failure so a
      // concurrent/late caller cannot obscure it with "G1Platform is closed".
      this.#startFailed = true;
      this.#startFailure = error;
      await this.#disposeStartedResources();
      throw error;
    }
  }

  readonly dispose = async (): Promise<void> => {
    if (this.#disposed) return;
    this.#disposed = true;
    await this.#disposeStartedResources();
  };

  #definition(route: ResolvedG1DshRoute): DshToolDefinition {
    const timeoutMs = this.#routeTimeout(route);
    return {
      name: route.name,
      description: route.description,
      parameters: route.parameters,
      timeoutMs,
      isConcurrencySafe: () => route.isConcurrencySafe,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderG1DshToolValue(value),
      },
      execute: async (args, exec) => this.#executeRoute(
        route,
        requireJsonObject(args),
        exec,
        timeoutMs,
      ),
    };
  }

  async #executeRoute(
    route: ResolvedG1DshRoute,
    args: JsonObject,
    exec: ToolRunContext,
    timeoutMs: number,
  ): Promise<G1DshToolValue> {
    if (!this.#started || this.#disposed) throw new Error("G1 in-process runtime is unavailable");
    const policy = this.#policyFor(exec);
    const capability = this.#dshRuntime.agentPlugins.get(policy.config.pluginId);
    if (capability === undefined) {
      throw new G1DshToolError(
        "AGENT_CAPABILITY_UNAVAILABLE",
        `DSH Agent plugin '${policy.config.pluginId}' is not registered`,
      );
    }
    if (!capability.toolAllowlist.includes(route.name)) {
      throw new G1DshToolError(
        "POLICY_REJECTED",
        `Agent plugin '${policy.config.pluginId}' does not allow G1 tool '${route.name}'`,
      );
    }
    if ((route.name === "read_camera" || route.name === "read_depth")
      && !capability.requiredModalities.includes("image")) {
      throw new G1DshToolError(
        "MODEL_MODALITY_UNAVAILABLE",
        `Agent plugin '${policy.config.pluginId}' is text-only; ${route.name} was rejected before sensor execution`,
      );
    }
    if (!policy.semanticTools.has("*") && !policy.semanticTools.has(route.name)) {
      throw new G1DshToolError(
        "POLICY_REJECTED",
        `Agent '${policy.agentId}' cannot call G1 tool '${route.name}'`,
      );
    }
    const values: Array<{ name: string; value: G1DshToolValue }> = [];
    for (const [index, physicalToolName] of route.physicalTools.entries()) {
      exec.signal.throwIfAborted();
      const commandId = route.physicalTools.length === 1
        ? String(exec.callId)
        : `${String(exec.callId)}:${index + 1}`;
      const invocation: Invocation = {
        commandId,
        runId: String(exec.rootCallId),
        robotId: this.platform.profile.robotId,
        principal: policy.principal,
        toolName: physicalToolName,
        args: route.passArguments ? structuredClone(args) : {},
        deadlineMs: this.#now() + timeoutMs,
        sourceAgentId: policy.agentId,
        sourceSessionId: policy.agentId,
        priorityTier: policy.config.priorityTier,
      };
      this.telemetry.startInvocation(invocation);
      const result = await this.execution.execute(invocation, { signal: exec.signal });
      this.telemetry.finishInvocation(result);
      const canonical = successfulValue(result);
      const value = await attachG1Image(
        physicalToolName,
        canonical,
        this.#attachments,
        exec.signal,
        this.config.retainRawMedia,
        (image) => this.#publishLiveImage(image),
      );
      values.push({ name: physicalToolName, value });
    }
    if (values.length === 1) return values[0]!.value;
    return Object.freeze({
      canonical: Object.fromEntries(values.map(({ name, value }) => [name, value.canonical])),
    });
  }

  #policyFor(exec: ToolRunContext): AgentPolicy {
    const agentId = exec.agent?.id;
    if (agentId === undefined) {
      throw new G1DshToolError("UNTRUSTED_PRINCIPAL", "G1 tools require Agent-scoped execution");
    }
    const policy = this.#policies.get(String(agentId));
    if (policy === undefined) {
      throw new G1DshToolError(
        "UNTRUSTED_PRINCIPAL",
        `DSH Agent '${String(agentId)}' has no server-established G1 principal mapping`,
      );
    }
    return policy;
  }

  #configurePolicies(configs: readonly PrincipalConfig[]): void {
    for (const config of configs) {
      const agentId = String(stableAgentSessionId(this.platform.profile.robotId, config.pluginId));
      const principal: Principal = Object.freeze({
        id: config.principalId,
        kind: config.kind ?? "agent",
        roles: Object.freeze([...config.roles]),
      });
      this.#policies.set(agentId, Object.freeze({
        config,
        agentId,
        principal,
        semanticTools: new Set(config.toolAllowlist),
      }));
    }
  }

  #routeTimeout(route: ResolvedG1DshRoute): number {
    const physicalTimeout = Math.max(...route.physicalTools.map((name) =>
      this.platform.tools.find(({ descriptor }) => descriptor.name === name)!.descriptor.deadlineMs));
    return Math.min(this.config.maxToolTimeoutMs, Math.max(physicalTimeout, 5_000));
  }

  #startActiveHealthMonitor(): void {
    if (this.#healthTimer !== undefined) return;
    this.#healthTimer = setInterval(() => {
      if (this.safetyState.snapshot.state === "ACTIVE") {
        const staleReason = this.#staleSafetyHeartbeatReason();
        if (staleReason !== undefined) {
          void this.#enterFailStop(staleReason)
            .catch((error) => this.#reportError(error));
          return;
        }
      }
      if (this.#healthCheck !== undefined) return;
      const check = this.#runActiveHealthCheck()
        .then(async (health) => {
          if (health !== undefined && (!health.healthy || !health.topicsFresh)
            && this.safetyState.snapshot.state === "ACTIVE") {
            await this.#enterFailStop(
              health.reason ?? "G1 active health check failed",
            );
          }
        })
        .catch((error) => this.#reportError(error))
        .finally(() => {
          if (this.#healthCheck === check) this.#healthCheck = undefined;
        });
      this.#healthCheck = check;
    }, this.config.activeHealthCheckIntervalMs);
    this.#healthTimer.unref?.();
  }

  async #runActiveHealthCheck(): Promise<Awaited<ReturnType<SafetyHealthPort["probe"]>> | undefined> {
    this.telemetry.refresh();
    await this.#checkDeterministicFall();
    if (this.safetyState.snapshot.state !== "ACTIVE") return undefined;
    const snapshot = this.platform.topicHealthSnapshot();
    if (!snapshot.healthy) {
      return { healthy: false, topicsFresh: false, reason: topicHealthReason(snapshot, true) };
    }
    return this.health.probe(new AbortController().signal);
  }

  async #probeSafetyHrHealth(signal: AbortSignal): Promise<{
    readonly healthy: boolean;
    readonly reason?: string;
    readonly deferred?: boolean;
  }> {
    const pluginId = this.config.safetyAgentPluginId;
    if (pluginId === undefined) {
      return { healthy: false, reason: "No Safeguard HR plugin is configured" };
    }
    const view = this.#dshRuntime.supervisor.get(this.platform.profile.robotId, pluginId);
    if (view === undefined) {
      return { healthy: false, reason: `Safeguard HR '${pluginId}' is unavailable` };
    }
    this.#lastSafetyHeartbeatAtMs = this.#now();
    // One real model turn proves the route after startup/fail-stop. The next
    // Core boot/recovery probes are lightweight Agent/runtime heartbeats and
    // never append repetitive sensor turns to the durable Session.
    if (this.#bootSafetyCanaryCompleted) return { healthy: true };
    const auditId = `safety-health:${randomUUID()}`;
    const probeStartedAtMs = this.#now();
    this.#safetyCanaryStartedAtMs = probeStartedAtMs;
    try {
      const verdict = await this.safetyAudit.audit({
        auditId,
        kind: "health_probe",
        robotId: this.platform.profile.robotId,
        deadlineMs: this.#now() + this.config.safetyReviewTimeoutMs,
        sensorEvidence: this.#structuredSafetyEvidence(),
      }, signal);
      if (verdict.verdict === "emergency") {
        await this.safetySupervisor.latchEmergency(
          `Safeguard health probe emergency: ${verdict.reason}`,
        );
        return { healthy: false, reason: verdict.reason };
      }
      if (verdict.verdict === "allow") {
        this.#bootSafetyCanaryCompleted = true;
        this.#lastSafetyHeartbeatAtMs = this.#now();
        return { healthy: true };
      }
      return { healthy: false, reason: `Safeguard health probe blocked: ${verdict.reason}` };
    } catch (error) {
      if (error instanceof SafetyAuditError && error.code === "DEFERRED") {
        return { healthy: false, deferred: true, reason: error.message };
      }
      return { healthy: false, reason: `Safeguard health probe failed: ${errorMessage(error)}` };
    } finally {
      if (this.#safetyCanaryStartedAtMs === probeStartedAtMs) {
        this.#safetyCanaryStartedAtMs = undefined;
      }
    }
  }

  #structuredSafetyEvidence(): JsonObject {
    const topics = this.platform.topicHealthSnapshot();
    const jointStates = this.platform.sensors.jointStates();
    const ageRatios = topics.topics.flatMap((topic) =>
      topic.ageMs === null || topic.maxAgeMs <= 0 ? [] : [topic.ageMs / topic.maxAgeMs]);
    return {
      capturedAtMs: this.#now(),
      imu: this.platform.sensors.imu(),
      battery: this.platform.sensors.battery(),
      jointSummary: compactJointSafetyEvidence(jointStates),
      pose: this.platform.sensors.pose(),
      topicHealth: {
        healthy: topics.healthy,
        checkedAtMs: topics.checkedAtMs,
        topicCount: topics.topics.length,
        maximumAgeRatio: ageRatios.length === 0 ? null : Math.max(...ageRatios),
        freshTopics: topics.topics.map((topic) => topic.topic),
      },
    };
  }

  #staleSafetyHeartbeatReason(): string | undefined {
    if (this.#lastSafetyHeartbeatAtMs === undefined) {
      return "Safeguard HR has not produced a runtime heartbeat";
    }
    const ageMs = Math.max(0, this.#now() - this.#lastSafetyHeartbeatAtMs);
    if (ageMs < this.config.safetyHrLivenessTimeoutMs) return undefined;
    if (this.#safetyCanaryStartedAtMs !== undefined) {
      const probeAgeMs = Math.max(0, this.#now() - this.#safetyCanaryStartedAtMs);
      if (probeAgeMs < this.config.safetyHrLivenessTimeoutMs) return undefined;
    }
    return `Safeguard HR heartbeat is stale (${ageMs}ms >= ${this.config.safetyHrLivenessTimeoutMs}ms)`;
  }

  #enterFailStop(reason: string): Promise<void> {
    this.#bootSafetyCanaryCompleted = false;
    return this.safetySupervisor.enterFailStop(reason);
  }

  async #checkDeterministicFall(): Promise<void> {
    if (this.#fallLatched || this.safetyState.snapshot.state === "ESTOP_LATCHED") return;
    const fall = this.#fallObservation();
    if (fall !== undefined) await this.#latchFall(fall);
  }

  #fallObservation(): { readonly roll: number; readonly pitch: number; readonly reason: string } | undefined {
    let roll: number;
    let pitch: number;
    try {
      const imu = this.platform.sensors.imu();
      const rpy = imu.rpy_rad;
      if (!Array.isArray(rpy) || typeof rpy[0] !== "number" || typeof rpy[1] !== "number") return undefined;
      [roll, pitch] = rpy;
    } catch {
      return undefined;
    }
    if (Math.max(Math.abs(roll), Math.abs(pitch)) < this.config.fallTiltThresholdRad) return undefined;
    return {
      roll,
      pitch,
      reason: `Deterministic IMU fall threshold exceeded (roll=${roll.toFixed(3)}, pitch=${pitch.toFixed(3)})`,
    };
  }

  async #latchFall(fall: { readonly roll: number; readonly pitch: number; readonly reason: string }): Promise<void> {
    if (this.#fallLatched || this.safetyState.snapshot.state === "ESTOP_LATCHED") return;
    this.#fallLatched = true;
    try {
      // Physical protection is ordered before any Agent notification.
      await this.safetySupervisor.latchEmergency(fall.reason);
    } finally {
      this.events.enqueue({
        eventId: randomUUID(),
        type: "robot.fall",
        severity: "critical",
        source: { kind: "robot", id: this.platform.profile.robotId },
        timestampMs: this.#now(),
        payload: {
          rollRad: fall.roll,
          pitchRad: fall.pitch,
          thresholdRad: this.config.fallTiltThresholdRad,
        },
      });
      this.telemetry.refresh();
    }
  }

  #startEventPump(): void {
    if (this.#eventPump !== undefined) return;
    this.#eventPump = this.#pumpEvents().catch((error) => {
      if (!this.#eventController.signal.aborted) this.#reportError(error);
    });
  }

  async #pumpEvents(): Promise<void> {
    while (!this.#eventController.signal.aborted) {
      const event = await this.events.next(this.#eventController.signal);
      if (DOMAIN_REQUEST_EVENTS.has(event.type)) {
        const domain = this.#domainTools;
        const providerSignal = this.#domainProviderController?.signal;
        if (domain === undefined || providerSignal === undefined || !domain.handlesEvent(event.type)) {
          this.#reportError(new Error(
            `DOMAIN_TOOLS_UNAVAILABLE: ${event.type} requires clawspineDomainTools`,
          ));
          this.events.enqueue(domainRequestRejected(
            event,
            domain?.targetForEvent(event.type),
            "DOMAIN_TOOLS_UNAVAILABLE",
            `${event.type} requires clawspineDomainTools`,
            this.#now(),
          ));
          continue;
        }
        this.#enqueueDomainRequest(domain, providerSignal, event);
        continue;
      }
      const message = {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ protocol: "clawspine.robot-event.v1", event }),
        }] as const,
      };
      for (const agent of this.config.agents) {
        const spec = this.#dshRuntime.agentPlugins.get(agent.pluginId);
        if (spec === undefined) continue;
        const subscribed = spec.subscriptions.includes(event.type)
          || spec.subscriptions.includes("*")
          || (event.severity === "critical" && agent.pluginId === this.config.safetyAgentPluginId);
        if (!subscribed) continue;
        try {
          if (event.severity === "critical") {
            this.#dshRuntime.supervisor.steer(
              this.platform.profile.robotId,
              agent.pluginId,
              message,
            );
          } else {
            this.#agentEventDispatchers.get(agent.pluginId)?.queue.enqueue(event);
          }
        } catch (error) {
          this.#reportError(error);
          if (event.severity === "critical" && this.safetyState.snapshot.state === "ACTIVE") {
            await this.#enterFailStop(
              `Critical RobotEvent delivery failed: ${errorMessage(error)}`,
            );
          }
        }
      }
    }
  }

  #enqueueDomainRequest(
    domain: ClawSpineDomainToolsPort,
    providerSignal: AbortSignal,
    event: RobotEvent,
  ): void {
    const targetPluginId = domain.targetForEvent(event.type);
    if (targetPluginId === undefined) {
      this.events.enqueue(domainRequestRejected(
        event,
        undefined,
        "DOMAIN_ROUTE_UNAVAILABLE",
        `no target route exists for ${event.type}`,
        this.#now(),
      ));
      return;
    }
    let queue = this.#domainQueues.get(targetPluginId);
    if (queue === undefined) {
      queue = {
        targetPluginId,
        pending: [],
        active: undefined,
        running: false,
        enqueued: 0,
        completed: 0,
        coalesced: 0,
        dropped: 0,
      };
      this.#domainQueues.set(targetPluginId, queue);
    }
    if (event.coalesceKey !== undefined) {
      const index = queue.pending.findIndex((candidate) =>
        candidate.type === event.type && candidate.coalesceKey === event.coalesceKey);
      if (index >= 0) {
        queue.pending[index] = event;
        queue.coalesced += 1;
        this.telemetry.refresh();
        return;
      }
    }
    const occupied = queue.pending.length + (queue.active === undefined ? 0 : 1);
    if (occupied >= this.config.domainRequestQueueCapacity) {
      queue.dropped += 1;
      this.events.enqueue(domainRequestRejected(
        event,
        targetPluginId,
        "DOMAIN_REQUEST_QUEUE_OVERFLOW",
        `domain request queue for ${targetPluginId} reached capacity ${this.config.domainRequestQueueCapacity}`,
        this.#now(),
      ));
      this.telemetry.refresh();
      return;
    }
    queue.pending.push(event);
    queue.enqueued += 1;
    this.telemetry.refresh();
    if (queue.running) return;
    this.#startDomainWorker(domain, providerSignal, queue);
  }

  #startDomainWorker(
    domain: ClawSpineDomainToolsPort,
    providerSignal: AbortSignal,
    queue: DomainRequestQueue,
  ): void {
    if (queue.running || providerSignal.aborted || this.#eventController.signal.aborted) return;
    queue.running = true;
    let worker!: Promise<void>;
    worker = this.#pumpDomainRequests(domain, providerSignal, queue).finally(() => {
      queue.running = false;
      queue.active = undefined;
      this.#domainWorkers.delete(worker);
      this.telemetry.refresh();
      // Close the empty-queue/worker-finally race: an item may arrive after
      // the pump observes empty while `running` is still true.
      if (queue.pending.length > 0) this.#startDomainWorker(domain, providerSignal, queue);
    });
    this.#domainWorkers.add(worker);
  }

  async #pumpDomainRequests(
    domain: ClawSpineDomainToolsPort,
    providerSignal: AbortSignal,
    queue: DomainRequestQueue,
  ): Promise<void> {
    while (!providerSignal.aborted && !this.#eventController.signal.aborted) {
      const event = queue.pending.shift();
      if (event === undefined) return;
      queue.active = event;
      this.telemetry.refresh();
      try {
        const result = await domain.dispatchRobotEvent(
          this.platform.profile.robotId,
          event,
          providerSignal,
        );
        queue.completed += 1;
        if (!this.#eventController.signal.aborted) this.events.enqueue(result);
      } catch (error) {
        if (!providerSignal.aborted && !this.#eventController.signal.aborted) {
          this.#reportError(error);
          this.events.enqueue(domainRequestRejected(
            event,
            queue.targetPluginId,
            "DOMAIN_REQUEST_FAILED",
            errorMessage(error),
            this.#now(),
          ));
        }
      } finally {
        queue.active = undefined;
        this.telemetry.refresh();
      }
    }
  }

  async #pumpAgentEvents(pluginId: string, queue: BoundedEventQueue): Promise<void> {
    while (!this.#eventController.signal.aborted) {
      const event = await queue.next(this.#eventController.signal);
      this.#dshRuntime.supervisor.followup(
        this.platform.profile.robotId,
        pluginId,
        {
          content: [{
            type: "text",
            text: JSON.stringify({ protocol: "clawspine.robot-event.v1", event }),
          }],
        },
      );
      // Do not turn DSH's internal followup queue into an unbounded shadow
      // queue: dequeue this Agent's next event only after its turn is idle.
      await this.#dshRuntime.supervisor.whenIdle(this.platform.profile.robotId, pluginId);
    }
  }

  async #independentZeroAndStand(reason: string): Promise<void> {
    const invocation: Invocation = {
      commandId: `safety:${randomUUID()}`,
      runId: `safety:${randomUUID()}`,
      robotId: this.platform.profile.robotId,
      principal: { id: "core:safety-supervisor", kind: "service", roles: ["safety"] },
      toolName: this.platform.immediateStopTool.descriptor.name,
      args: { reason },
      deadlineMs: this.#now() + 2_000,
      sourceAgentId: "core:safety-supervisor",
      sourceSessionId: "core:safety-supervisor",
      priorityTier: "emergency",
    };
    await this.platform.immediateStopTool.execute({}, {
      invocation,
      signal: new AbortController().signal,
      emit: (event) => this.events.enqueue(event),
    });
  }

  async #publishLiveImage(image: G1LiveImage): Promise<void> {
    const provider = this.#mediaProvider;
    if (provider === undefined) return;
    const previous = this.#liveMedia.get(image.kind);
    try {
      if (previous !== undefined) provider.revoke(previous.url);
      const published = provider.publish({
        robotId: this.platform.profile.robotId,
        kind: image.kind,
        mediaType: image.mediaType,
        data: image.data,
      });
      this.#liveMedia.set(image.kind, {
        ...published,
        capturedAtMs: image.capturedAtMs,
        width: image.width,
        height: image.height,
      });
      this.telemetry.refresh();
      this.#scheduleMediaRenewal();
    } catch (error) {
      this.#liveMedia.delete(image.kind);
      this.#reportError(error);
      // Robot View availability must never turn a successful sensor read into
      // a robot/Agent execution failure. The Session attachment remains valid.
    }
  }

  #startPointCloudPublisher(): void {
    if (!this.config.pointCloudEnabled || this.#pointCloudTimer !== undefined) return;
    this.#pointCloudTimer = setInterval(() => {
      this.#publishPointCloud();
    }, this.config.pointCloudIntervalMs);
    this.#pointCloudTimer.unref?.();
  }

  /**
   * Project the latest depth frame into a bounded world-frame cloud and publish
   * it as opaque media. This is presentation-only: a failure is reported in the
   * Robot View and never touches safety state or execution.
   */
  #publishPointCloud(): void {
    const provider = this.#mediaProvider;
    if (provider === undefined || this.#disposed || !this.#started) return;
    let frame: PointCloudFrame;
    try {
      frame = this.platform.pointCloudFrame({
        stride: this.config.pointCloudStride,
        maxPoints: this.config.pointCloudMaxPoints,
        minRangeM: this.config.pointCloudMinRangeM,
        maxRangeM: this.config.pointCloudMaxRangeM,
        color: this.config.pointCloudColor,
      });
    } catch (error) {
      const reason = error instanceof PointCloudUnavailableError
        ? `${error.code}: ${error.message}`
        : errorMessage(error);
      if (reason !== this.#pointCloudReason) {
        this.#pointCloudReason = reason;
        this.telemetry.refresh();
      }
      return;
    }
    const previous = this.#pointCloudMedia;
    try {
      if (previous !== undefined) provider.revoke(previous.url);
      const published = provider.publish({
        robotId: this.platform.profile.robotId,
        kind: "pointcloud",
        mediaType: POINT_CLOUD_MEDIA_TYPE,
        data: frame.data,
      });
      this.#pointCloudMedia = {
        ...published,
        capturedAtMs: frame.capturedAtMs,
        pointCount: frame.pointCount,
        hasColor: frame.hasColor,
        stride: frame.stride,
        frame: frame.frame,
        intrinsicsRescaled: frame.intrinsicsRescaled,
      };
      this.#pointCloudReason = undefined;
      this.telemetry.refresh();
    } catch (error) {
      this.#pointCloudMedia = undefined;
      this.#pointCloudReason = errorMessage(error);
      this.#reportError(error);
    }
  }

  #scheduleMediaRenewal(): void {
    this.#clearMediaRenewTimer();
    const provider = this.#mediaProvider;
    // Keep compatibility with an older optional UI Host at runtime. Such a
    // Host retains the original short-lived behavior instead of failing G1.
    if (provider === undefined || typeof provider.renew !== "function"
      || this.#liveMedia.size === 0 || this.#disposed) return;
    const earliestExpiryMs = Math.min(
      ...[...this.#liveMedia.values()].map(({ expiresAtMs }) => expiresAtMs),
    );
    const remainingMs = earliestExpiryMs - this.#now();
    // Renew at half-life. A 250ms floor prevents a hostile/mistaken tiny Host
    // TTL from creating a tight loop; that configuration simply expires.
    const delayMs = Math.min(
      2_147_483_647,
      Math.max(250, Math.floor(remainingMs / 2)),
    );
    this.#mediaRenewTimer = setTimeout(() => {
      this.#mediaRenewTimer = undefined;
      this.#renewLiveMedia();
    }, delayMs);
    this.#mediaRenewTimer.unref?.();
  }

  #renewLiveMedia(): void {
    const provider = this.#mediaProvider;
    if (provider === undefined || typeof provider.renew !== "function" || this.#disposed) return;
    let changed = false;
    for (const [kind, current] of [...this.#liveMedia.entries()]) {
      try {
        const renewed = provider.renew(current.url);
        if (renewed === undefined) {
          this.#liveMedia.delete(kind);
        } else {
          this.#liveMedia.set(kind, {
            ...renewed,
            capturedAtMs: current.capturedAtMs,
            width: current.width,
            height: current.height,
          });
        }
      } catch (error) {
        this.#liveMedia.delete(kind);
        this.#reportError(error);
      }
      changed = true;
    }
    if (changed) this.telemetry.refresh();
    this.#scheduleMediaRenewal();
  }

  #clearMediaRenewTimer(): void {
    if (this.#mediaRenewTimer !== undefined) clearTimeout(this.#mediaRenewTimer);
    this.#mediaRenewTimer = undefined;
  }

  async #disposeStartedResources(): Promise<void> {
    this.#clearMediaRenewTimer();
    if (this.#pointCloudTimer !== undefined) clearInterval(this.#pointCloudTimer);
    this.#pointCloudTimer = undefined;
    this.#pointCloudMedia = undefined;
    if (this.#healthTimer !== undefined) clearInterval(this.#healthTimer);
    this.#healthTimer = undefined;
    this.#eventController.abort(new Error("G1 event dispatcher disposed"));
    this.#domainProviderController?.abort(new Error("G1 domain dispatcher disposed"));
    this.#domainProviderController = undefined;
    for (const queue of this.#domainQueues.values()) queue.pending.length = 0;
    await this.#eventPump?.catch(() => undefined);
    this.#eventPump = undefined;
    await Promise.allSettled([...this.#domainWorkers]);
    this.#domainWorkers.clear();
    await this.#telemetryDisposer?.();
    this.#telemetryDisposer = undefined;
    this.telemetry.close();
    while (this.#dshDisposers.length > 0) this.#dshDisposers.pop()?.();
    this.safetySupervisor.dispose();
    this.execution.dispose({ code: "CANCELLED", message: "G1 Cordis plugin disposed" });
    try {
      for (const pluginId of this.#openedAgentPlugins.splice(0).reverse()) {
        await this.#dshRuntime.supervisor.disposeAgent(this.platform.profile.robotId, pluginId);
      }
      await Promise.all([...this.#agentEventDispatchers.values()].map(({ pump }) => pump));
      this.#agentEventDispatchers.clear();
      await this.platform.close();
    } finally {
      this.#started = false;
    }
  }

  #reportError(error: unknown): void {
    this.#onError?.(error);
  }

  #telemetryProjection(): { readonly state: JsonObject; readonly synchronized: boolean } {
    const topicHealth = this.platform.topicHealthSnapshot();
    const state: JsonObject = {
      topicHealth: topicHealth.topics.map((topic) => ({
        name: topic.topic,
        status: topic.status === "fresh" ? "healthy" : topic.status,
        ...(topic.ageMs === null ? {} : { ageMs: topic.ageMs }),
        ...(topic.lastReceivedAtMs === null ? {} : { lastMessageAtMs: topic.lastReceivedAtMs }),
      })),
      safety: {
        state: this.safetyState.snapshot.state,
        intentKernelStatus: this.safetyIntentKernel.status,
        hrLivenessTimeoutMs: this.config.safetyHrLivenessTimeoutMs,
        reviewTimeoutMs: this.config.safetyReviewTimeoutMs,
        hrProbeInFlight: this.#safetyCanaryStartedAtMs !== undefined,
        bootSafetyCanaryCompleted: this.#bootSafetyCanaryCompleted,
        ...(this.#lastSafetyHeartbeatAtMs === undefined
          ? {}
          : { hrHeartbeatAgeMs: Math.max(0, this.#now() - this.#lastSafetyHeartbeatAtMs) }),
        ...(this.safetyState.snapshot.reason === undefined
          ? {}
          : { reason: this.safetyState.snapshot.reason }),
        updatedAtMs: this.safetyState.snapshot.changedAtMs,
      },
      resourceLocks: this.execution.arbitrator.snapshot().flatMap((lease) =>
        lease.resources.map((resource) => ({
          resource,
          holderCommandId: lease.commandId,
          priorityTier: lease.priorityTier,
          preemptible: lease.preemptible,
          cancellationRequested: lease.cancellationRequested,
        }))),
      agents: Object.fromEntries(this.config.agents.map(({ pluginId }) => {
        let status = "unavailable";
        try {
          status = this.#dshRuntime.supervisor.get(
            this.platform.profile.robotId,
            pluginId,
          )?.status ?? "unavailable";
        } catch {
          // A disappearing Agent is represented as unavailable, never omitted.
        }
        return [pluginId, { status, updatedAtMs: this.#now() }];
      })),
      domainRequestQueues: [...this.#domainQueues.values()].map((queue) => ({
        targetPluginId: queue.targetPluginId,
        capacity: this.config.domainRequestQueueCapacity,
        pending: queue.pending.length,
        inFlight: queue.active === undefined ? 0 : 1,
        enqueued: queue.enqueued,
        completed: queue.completed,
        coalesced: queue.coalesced,
        dropped: queue.dropped,
      })),
    };
    const media = Object.fromEntries([...this.#liveMedia.entries()]
      .filter(([, value]) => value.expiresAtMs > this.#now())
      .map(([kind, value]) => [kind, {
        url: value.url,
        mediaType: value.mediaType,
        capturedAtMs: value.capturedAtMs,
        width: value.width,
        height: value.height,
        expiresAtMs: value.expiresAtMs,
      }]));
    if (Object.keys(media).length > 0) state.media = media;
    const cloud = this.#pointCloudMedia;
    if (cloud !== undefined && cloud.expiresAtMs > this.#now()) {
      state.pointCloud = {
        url: cloud.url,
        mediaType: cloud.mediaType,
        pointCount: cloud.pointCount,
        hasColor: cloud.hasColor,
        stride: cloud.stride,
        frame: cloud.frame,
        capturedAtMs: cloud.capturedAtMs,
        intrinsicsRescaled: cloud.intrinsicsRescaled,
      };
    } else if (this.config.pointCloudEnabled) {
      state.pointCloudUnavailableReason = this.#pointCloudReason
        ?? "no depth point cloud has been projected yet";
    }
    const model = this.#robotModel;
    if (model !== undefined) {
      state.model = {
        format: "urdf",
        url: model.entryUrl,
        revision: model.revision,
        upAxis: "z",
        ...(this.config.robotModelRootHeightM === undefined
          ? {}
          : { rootHeightM: this.config.robotModelRootHeightM }),
      };
    }
    const blackboard: JsonObject = {};
    try {
      const value = this.platform.sensors.jointStates();
      const source = value.joint_states;
      if (source !== null && typeof source === "object" && !Array.isArray(source)) {
        state.joints = Object.fromEntries(Object.entries(source).map(([name, raw]) => {
          const joint = raw as JsonObject;
          return [name, {
            position: joint.position_rad ?? 0,
            velocity: joint.velocity_rad_s ?? 0,
            effort: joint.torque_nm ?? 0,
          }];
        }));
      }
    } catch {
      // Missing latest-only sensor values stay absent while topicHealth explains why.
    }
    try {
      const pose = this.platform.sensors.pose();
      const quaternion = pose.quaternion;
      state.pose = {
        frame: pose.frame ?? "world",
        x: pose.x ?? 0,
        y: pose.y ?? 0,
        z: pose.z ?? 0,
        yaw: pose.yaw_rad ?? 0,
        // The full odometry orientation, so the Robot View shows the measured
        // base attitude instead of a yaw-only reconstruction.
        ...(Array.isArray(quaternion) && quaternion.length === 4
          ? {
            qx: quaternion[0] ?? 0,
            qy: quaternion[1] ?? 0,
            qz: quaternion[2] ?? 0,
            qw: quaternion[3] ?? 1,
          }
          : {}),
      };
    } catch {
      // See topicHealth.
    }
    try { blackboard.imu = this.platform.sensors.imu(); } catch { /* latest missing */ }
    try { blackboard.battery = this.platform.sensors.battery(); } catch { /* latest missing */ }
    state.blackboard = blackboard;
    return { state, synchronized: this.#started && topicHealth.healthy };
  }
}

function isClawSpineMediaHost(value: unknown): value is ClawSpineMediaHost {
  return value !== null
    && typeof value === "object"
    && typeof (value as { registerProvider?: unknown }).registerProvider === "function";
}

function isClawSpineRobotModelHost(value: unknown): value is ClawSpineRobotModelHost {
  return value !== null
    && typeof value === "object"
    && typeof (value as { registerProvider?: unknown }).registerProvider === "function";
}

function isClawSpineDomainToolsPort(value: unknown): value is ClawSpineDomainToolsPort {
  return value !== null
    && typeof value === "object"
    && typeof (value as { handlesEvent?: unknown }).handlesEvent === "function"
    && typeof (value as { targetForEvent?: unknown }).targetForEvent === "function"
    && typeof (value as { dispatchRobotEvent?: unknown }).dispatchRobotEvent === "function";
}

function domainRequestRejected(
  event: RobotEvent,
  targetPluginId: string | undefined,
  errorCode: string,
  reason: string,
  timestampMs: number,
): RobotEvent {
  const failureType = event.type === "mission.requested" ? "mission.blocked"
    : event.type === "maintenance.requested" ? "maintenance.failed"
      : event.type === "navigation.requested" ? "navigation.blocked"
        : event.type === "vision.requested" ? "vision.failed"
          : "domain.request.failed";
  return {
    eventId: `domain-rejected:${randomUUID()}`,
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    type: failureType,
    severity: "error",
    source: { kind: "system", id: "clawspine-platform-g1-dsh" },
    timestampMs,
    payload: {
      requestEventId: event.eventId,
      requestType: event.type,
      ...(targetPluginId === undefined ? {} : { targetPluginId }),
      rejected: true,
      errorCode,
      reason,
    },
  };
}

export class G1DshToolError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "G1DshToolError";
  }
}

export const productionG1PlatformFactory: G1PlatformFactory = Object.freeze({
  create(config: Parameters<G1PlatformFactory["create"]>[0]) {
    return createProductionG1Platform({
      nodeName: config.nodeName,
      shadow: config.mode === "shadow",
      watchdogSocketPath: config.watchdogSocketPath,
      ...(config.controller === undefined ? {} : { controller: config.controller }),
      ...(config.sonicBaseHeightM === undefined
        ? {}
        : { sonicBaseHeightM: config.sonicBaseHeightM }),
      ...(config.sonicLocomotionMode === undefined
        ? {}
        : { sonicLocomotionMode: config.sonicLocomotionMode }),
      ...(config.watchdogOwnerId === undefined ? {} : { ownerId: config.watchdogOwnerId }),
    });
  },
});

function successfulValue(result: ToolExecutionResult): JsonValue {
  if (result.status === "succeeded") return result.canonicalJson;
  throw new G1DshToolError(
    result.status === "rejected" || result.status === "aborted"
      ? result.errorCode
      : "EXECUTION_ERROR",
    `G1 Core execution ${result.status}: ${result.reason}`,
  );
}

function requireJsonObject(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("G1 tool arguments must be a JSON object");
  }
  return structuredClone(value) as JsonObject;
}

function compactJointSafetyEvidence(value: JsonObject): JsonObject {
  const source = value.joint_states;
  if (source === null || typeof source !== "object" || Array.isArray(source)) {
    return { numJoints: 0, nonFiniteValues: 1 };
  }
  let numJoints = 0;
  let nonFiniteValues = 0;
  let maxAbsVelocityRadS = 0;
  let maxAbsTorqueNm = 0;
  let minPositionRad = Number.POSITIVE_INFINITY;
  let maxPositionRad = Number.NEGATIVE_INFINITY;
  for (const raw of Object.values(source)) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      nonFiniteValues += 1;
      continue;
    }
    numJoints += 1;
    const joint = raw as JsonObject;
    const position = joint.position_rad;
    const velocity = joint.velocity_rad_s;
    const torque = joint.torque_nm;
    for (const candidate of [position, velocity, torque]) {
      if (typeof candidate !== "number" || !Number.isFinite(candidate)) nonFiniteValues += 1;
    }
    if (typeof position === "number" && Number.isFinite(position)) {
      minPositionRad = Math.min(minPositionRad, position);
      maxPositionRad = Math.max(maxPositionRad, position);
    }
    if (typeof velocity === "number" && Number.isFinite(velocity)) {
      maxAbsVelocityRadS = Math.max(maxAbsVelocityRadS, Math.abs(velocity));
    }
    if (typeof torque === "number" && Number.isFinite(torque)) {
      maxAbsTorqueNm = Math.max(maxAbsTorqueNm, Math.abs(torque));
    }
  }
  return {
    numJoints,
    nonFiniteValues,
    maxAbsVelocityRadS,
    maxAbsTorqueNm,
    positionRangeRad: [
      Number.isFinite(minPositionRad) ? minPositionRad : null,
      Number.isFinite(maxPositionRad) ? maxPositionRad : null,
    ],
    timestampMs: value.timestamp_ms ?? null,
  };
}

function topicHealthReason(snapshot: G1TopicHealthSnapshot, started: boolean): string {
  if (!started) return "G1 platform has not completed startup";
  const parts: string[] = [];
  if (snapshot.missingTopics.length > 0) parts.push(`missing: ${snapshot.missingTopics.join(", ")}`);
  if (snapshot.staleTopics.length > 0) parts.push(`stale: ${snapshot.staleTopics.join(", ")}`);
  return parts.length === 0 ? "G1 topic health is unavailable" : `G1 topic health failed (${parts.join("; ")})`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
