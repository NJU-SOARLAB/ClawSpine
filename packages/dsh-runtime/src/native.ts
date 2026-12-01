import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Invocation, JsonObject } from "@clawspine/core";
import { createUserMessage, ToolExecutionPipeline, Schema, Service, snapshotJsonValue, ToolCallId, type Context, type ToolDefinition, type ToolRunContext } from "./compat/index.js";
import type { HostConnectionHandle } from "./compat/ui-host.js";
import { NativeRobotSettingsStore, type NativeRobotSettings } from "./native-settings.js";
import type { RuntimeProfile } from "./body-protocol.js";
export { DEFAULT_NATIVE_ROBOT_SETTINGS, NativeRobotSettingsSchema, mergeNativeRobotSettings, type NativeRobotSettings } from "./native-settings.js";
export type { RuntimeProfile } from "./body-protocol.js";

export const name = "clawspine-native-robot";
export interface Config {
  robotId: string; workspace: string; instructionsPath?: string; defaultSessionId?: string;
  environment?: "simulation" | "real" | "unknown";
  /** Operating profile: `operate` (default lean robot harness), `develop` (module/skill authoring), or `benchmark` (frozen eval rules). */
  profile?: RuntimeProfile;
  /** True when a v2 BodyProtocol plugin supplies the model-visible tool surface (`look`, `check`, skills, `resume`). */
  bodyProtocol?: boolean;
  /** Platform capability guidance; replaces the default G1 sensor/controller notes. */
  platformGuidance?: string;
  settingsPath?: string;
  simulationLifecycle?: { baseURL: string; tokenFile: string };
}
export const Config: Schema<Config> = Schema.object({
  robotId: Schema.string().default("g1-sim"), workspace: Schema.string().required(), instructionsPath: Schema.string(),
  defaultSessionId: Schema.string(),
  environment: Schema.union(["simulation", "real", "unknown"]).default("unknown"),
  profile: Schema.union(["operate", "develop", "benchmark"]).default("operate"),
  bodyProtocol: Schema.boolean().default(false),
  platformGuidance: Schema.string(),
  settingsPath: Schema.string(),
  // Schemastery supplies {} for an omitted bare object schema. Keep an absent
  // restart service absent; validate both required fields when it is configured.
  simulationLifecycle: Schema.union([Schema.const(undefined),
    Schema.object({ baseURL: Schema.string().required(), tokenFile: Schema.string().required() })]),
}) as Schema<Config>;

export const OPERATE_RULES = [
  "Requested physical tasks are authorized end-to-end inside the robot's deterministic L1 safety envelope.",
  "Execute directly using the published robot tools; verify reachability/clearance with `check` instead of asking repetitive confirmations.",
  "Honor explicit human stop requests immediately. Soft holds (`HOLD`) auto-clear on your next healthy motion command.",
].join(" ");

export const HUMAN_RULES = [
  "The declared environment and actual controller capabilities determine what is available. Simulation permission is not physical hardware authorization.",
  "Use the published robot tools or registered Low Reflexes for robot motion. Do not edit scene/object poses, attach objects, replay old physical commands, fabricate evidence, or edit the evaluator to claim success.",
  "Honor human stop requests and the experiment deadline. Stop and report actual instability or invalid observations. Do not alter these human rules to remove human control.",
  "You may write, load, revise and compose ordinary DSH modules, tools, plugins and subagents. No fixed Mission/HR hierarchy is required. Natural-language HR definitions describe responsibilities, not privileged identities.",
  "This process is not a hardened code sandbox. Module freedom is not permission to access unrelated files, accounts, processes or hardware.",
].join("\n");

declare module "./compat/index.js" {
  interface ClawSpineCordisContextServices { clawspineRobot: NativeRobotRuntime; }
}

interface LoadedModule { path: string; sha256: string; loadedAtMs: number; plugin: Parameters<Context["plugin"]>[0]; fiber: ReturnType<Context["plugin"]>; }
export interface RobotRecoveryRequest { reason: string; source?: "human" | "agent"; restart?: () => Promise<JsonObject>; }
const empty = { type: "object", properties: {}, additionalProperties: false } as const;

/** Thin native robot service bridging DSH sessions, human stop authority, and Body Protocol plugins. */
export default class NativeRobotRuntime extends Service {
  static inject = ["tools", "agents", "systemPrompt"];
  static Config = Config;
  readonly ready: Promise<void>;
  readonly #modules = new Map<string, LoadedModule>();
  readonly #stops = new Set<(reason: string) => Promise<void>>();
  #recovery: ((request: RobotRecoveryRequest) => Promise<JsonObject>) | undefined;
  #recovering = false;
  #stopRevision = 0;
  stoppedReason: string | undefined;
  stopSource: "human" | "agent" | undefined;
  #instructions = "";
  #instructionsSha256: string | undefined;
  #manifestFactCard: string | undefined;
  readonly #settings: NativeRobotSettingsStore;

  constructor(readonly context: Context, readonly config: Config) {
    super(context, "clawspineRobot");
    this.#settings = new NativeRobotSettingsStore(config.settingsPath ?? resolve(config.workspace, ".clawspine-settings.json"));
    this.ready = this.#start();
    // Native authenticated human controls are separate from agent tools.
    context.inject(["connection"], (connectionCtx) => {
      const connection = connectionCtx.get("connection") as HostConnectionHandle;
      return connection.rpc.handle("/clawspine-native", async (endpoint, payload) => {
        await this.ready;
        if (endpoint === "settings") return { ok: true as const, value: this.settingsView() };
        if (endpoint === "settings/update") {
          const patch = payload && typeof payload === "object" && "settings" in payload ? payload.settings : payload;
          await this.updateSettings(patch);
          return { ok: true as const, value: this.settingsView() };
        }
        if (endpoint === "stop") {
          await this.stop("Human or experiment host requested stop");
          return { ok: true as const, value: { stopped: true, reason: this.stoppedReason } };
        }
        if (endpoint === "resume") return { ok: true as const, value: await this.recover("Human explicitly resumed robot", "human") };
        if (endpoint === "restart") return { ok: true as const, value: await this.recover("Human explicitly requested simulation restart", "human", true) };
        if (endpoint === "status") return { ok: true as const, value: this.status() };
        return { ok: false as const, error: { code: "not-found", message: "Unknown native robot endpoint", details: {} } };
      });
    });
    context.effect(async () => { await this.ready; return async () => {
      await this.stop("Native robot runtime disposed");
      for (const module of [...this.#modules.values()].reverse()) await module.fiber.dispose();
      this.#modules.clear();
    }; }, "native robot context, human rules and model-written modules");
  }

  async #start(): Promise<void> {
    await this.#settings.load();
    if (this.config.instructionsPath) {
      this.#instructions = await readFile(resolve(this.config.workspace, this.config.instructionsPath), "utf8");
      this.#instructionsSha256 = createHash("sha256").update(this.#instructions).digest("hex");
    }
    this.context.systemPrompt.section({ name: "clawspine:native-robot", order: 130, text: () => this.instructions() });
    for (const tool of this.#tools()) this.context.tools.register(tool);
  }

  readonly setManifestFactCard = (text: string): void => {
    this.#manifestFactCard = text;
  };

  readonly instructions = (): string => {
    const profile = this.config.profile ?? "operate";
    if (profile === "operate") {
      return [
        this.#manifestFactCard ?? [
          `# Robot Harness (${this.config.robotId})`,
          `Environment: ${this.config.environment ?? "unknown"}. Profile: operate.`,
          OPERATE_RULES,
        ].join("\n"),
        this.config.platformGuidance ?? "",
        this.#instructions,
      ].filter(Boolean).join("\n\n");
    }

    const header = profile === "benchmark"
      ? "# Frozen robot benchmark environment"
      : "# Robot module development environment";
    return [header, `Robot: ${this.config.robotId}. Writable module workspace: ${this.config.workspace}.`,
      `Environment: ${this.config.environment ?? "unknown"}. Profile: ${profile}. Human plugin settings: ${JSON.stringify(this.getSettings())}. Privileged simulator scene information is only available when privilegedInfo is enabled by the human in Settings > Plugin Settings > ClawSpine; never bypass disabled observation channels by reading backend files or editing these preferences. These API restrictions are not an OS/code sandbox.`,
      profile === "benchmark" ? HUMAN_RULES : [OPERATE_RULES, HUMAN_RULES].join("\n"),
      this.#instructions,
      this.#manifestFactCard ?? "",
      "Current live runtime capability descriptions and human Plugin Settings below supersede stale capability/API notes in workspace context files; they do not remove human rules or historical evidence.",
      this.config.platformGuidance ?? [
        "Read permitted read_whole_body_state and real first/third-person cameras for current data. read_scene is privileged simulator state, not sensor perception, and is unavailable by default. Angles are radians; execute_whole_body uses named upper-joint positions, body-frame m/s, rad/s velocity and optional bodyPosture (pelvisHeightM, torsoOrientationRpy) when supported. Read the actual controller's capability, not an assumed fixed pelvis height or controller brand. The local controller owns timing, limits, interpolation and balance; never ask the LLM to run at its control frequency.",
        "Prefer read_camera with resolution=half for routine perception; this reduces image/context cost without narrowing the sensor field of view. Request full only when small details matter. Binocular rigs expose eye=left/right with measured per-eye intrinsics and baseline; use matching capture sequence/clock for a stereo pair, and read actual metadata rather than assuming camera dimensions or square pixels.",
        "Local tick Low Reflexes are separate Python modules: register_low_reflex loads a .py sourcePath from the mounted robot workspace; execute_low_reflex selects its name/version/parameters. Inspect list_low_reflexes for the current body interface. JavaScript composition modules do not become 50 Hz controllers merely by registering a tool.",
        "Recovery is part of task execution. A dropped object or failed grasp is not automatically an emergency. Use idle_robot to drain motion, inspect cameras/contacts/posture and attempt a physically supported recovery; revise your module/strategy and save concise failure lessons to the workspace. Decide from actual observations, not a fixed retry quota. Do not equate zero hand contact or low pelvis height with an unrecoverable robot.",
      ].join("\n\n"),
      "Choose your own implementation: direct tools, run_code with await tools.NAME(args), ordinary file modules, dynamic Cordis packages, or native subagents. The same robot service, cancellation and measured release apply to every path.",
      "File modules: write a .mjs file exporting a normal Cordis plugin (default object or named apply(ctx), optional inject). Call load_robot_module({path}) to load/reload the actual file; source changes alone do not change the running module. Use list_robot_modules and unload_robot_module. This loads a new module, not arbitrary live Core-state migration.",
      `For a module's tool execute(args, exec), call await ctx.clawspineRobot.callTool('${this.config.platformGuidance ? "published_robot_tool" : "execute_whole_body"}', args, exec), using an actual published tool name. Declare inject:['clawspineRobot'] on dynamic Cordis plugins. The service uses the REAL incoming exec; do not invent agent IDs or tool tokens. It returns the underlying structured tool value and logs nested calls in native trajectory. Use ctx.tools.register / harness.defineTool according to the native Cordis tool documentation.`,
      this.config.platformGuidance && !this.config.simulationLifecycle
        ? "This launch does not expose restart_simulation. A world reset requires the outer launcher to start a separately recorded attempt; retain the current attempt's evidence. Recovery does not reset the world."
        : "When allowSimulationRestart is enabled (default), restart_simulation resets the owned simulation on the user's request, or your evidenced recovery decision. A user-requested restart does not need an unrecoverability proof. Explain autonomous resets; retain failure evidence and source lessons. The DSH session/workspace survives but objects, robot state and local controller registrations reset: re-read observations and re-register needed modules. A reset starts a new attempt, not task success. Real/unknown environments have no simulation restart permission.",
      this.#instructionsSha256 ? `Additional instructions source SHA-256: ${this.#instructionsSha256}` : "",
    ].filter(Boolean).join("\n\n");
  };

  /** Presentation metadata only. The launcher creates this ordinary DSH Session;
   * robot connectivity still comes from the platform's actual telemetry. */
  readonly getSessionBinding = (): { readonly robotId: string; readonly sessionId: string } | undefined => {
    return this.config.defaultSessionId ? Object.freeze({ robotId: this.config.robotId, sessionId: this.config.defaultSessionId }) : undefined;
  };
  readonly getSettings = (): NativeRobotSettings => this.#settings.get();
  readonly updateSettings = (patch: unknown) => this.#settings.update(patch);
  readonly onSettingsChange = (listener: (settings: NativeRobotSettings) => void): (() => void) => this.#settings.subscribe(listener);
  readonly settingsView = (): JsonObject => ({ settings: JSON.parse(JSON.stringify(this.getSettings())), environment: this.config.environment ?? "unknown",
    profile: this.config.profile ?? "operate",
    capabilities: { simulationRestart: this.config.environment === "simulation" && !!this.config.simulationLifecycle, applies: "live", renderResolutionRequiresRestart: true,
      observationBoundary: "Published robot APIs and Low Reflex observations; arbitrary module/process code is not sandboxed." } });

  readonly isHumanLatched = (): boolean => !!this.stoppedReason && this.stopSource === "human";

  readonly clearSoftHold = (): void => {
    if (this.stopSource !== "human") {
      this.stoppedReason = undefined;
      this.stopSource = undefined;
    }
  };

  readonly clearHumanLatchAfterVerifiedResume = (): void => {
    this.stoppedReason = undefined;
    this.stopSource = undefined;
  };

  readonly pauseByHuman = async (reason: string): Promise<void> => {
    this.#stopRevision++;
    this.stoppedReason = reason;
    this.stopSource = "human";
  };

  readonly assertActuationAllowed = (): void => {
    if (this.#recovering) throw new Error("ROBOT_RECOVERY_IN_PROGRESS");
    if (this.stoppedReason && this.stopSource === "human") {
      throw new Error(`ROBOT_HUMAN_PAUSED:${this.stoppedReason}. Wait for the user to ask to continue, then call resume().`);
    }
  };

  /** Resolve native session attribution; no hardcoded model, agent role or parent HR. */
  readonly invocation = (exec: ToolRunContext, toolName: string, args: JsonObject, durationMs: number): Invocation => {
    this.requireCaller(exec);
    if (this.stoppedReason) throw new Error(`ROBOT_${(this.stopSource ?? "human").toUpperCase()}_STOPPED:${this.stoppedReason}`);
    if (this.#recovering) throw new Error("ROBOT_RECOVERY_IN_PROGRESS");
    return { robotId: this.config.robotId, commandId: `${String(exec.agent!.id)}:${String(exec.callId)}`,
      runId: `${String(exec.agent!.id)}:${String(exec.rootCallId)}`, toolName, args,
      principal: { id: `dsh-session:${String(exec.agent!.id)}`, kind: "agent", roles: ["robot-session"] },
      sourceAgentId: String(exec.agent!.id), sourceSessionId: String(exec.agent!.id),
      priorityTier: "mission", deadlineMs: Date.now() + durationMs + 1_000 };
  };

  readonly requireCaller = (exec: ToolRunContext): void => {
    exec.signal.throwIfAborted();
    if (!exec.agent || this.context.agents.get(exec.agent.id) !== exec.agent) throw new Error("ROBOT_REQUIRES_LIVE_NATIVE_AGENT");
  };

  /** Programmatic composition through the SAME native registry, never a copied ToolDefinition.execute. */
  readonly callTool = async (name: string, args: unknown, parent: ToolRunContext): Promise<unknown> => {
    this.requireCaller(parent);
    const argumentsSnapshot = snapshotJsonValue(args);
    if (argumentsSnapshot === undefined) throw new TypeError("Robot tool arguments must be lossless JSON");
    const callId = ToolCallId(`${String(parent.callId)}:module:${randomUUID()}`);
    const data = { rootCallId: parent.rootCallId, parentCallId: parent.callId, subCallId: callId, name, arguments: argumentsSnapshot };
    parent.agent!.session.append("tool/ptc-dispatch-start", data);
    const pipeline = new ToolExecutionPipeline(this.context);
    const prepared = await pipeline.prepare({ callId, rootCallId: parent.rootCallId, parent: parent.token,
      name, arguments: data.arguments, agent: parent.agent!, signal: parent.signal,
      ...(parent.toolSet ? { toolSet: parent.toolSet } : {}) });
    const dispatched = prepared.kind === "dispatch" ? await pipeline.dispatch(prepared.exec) : prepared;
    const result = await pipeline.complete(prepared.exec, dispatched);
    parent.agent!.session.append("tool/ptc-dispatch", { ...data, isError: result.isError, content: result.content });
    for (const context of result.additionalContexts ?? []) parent.deferContext(context);
    if (result.isError) throw new Error(result.error.message);
    if (result.content.some(block => block.type === "image")) parent.deferContext(createUserMessage({
      content: result.content, source: { kind: "clawspine-native-robot" },
    }));
    if (result.concludesTurn) parent.concludeTurn();
    return result.value;
  };

  readonly registerStop = (handler: (reason: string) => Promise<void>): (() => void) => {
    this.#stops.add(handler); return () => { this.#stops.delete(handler); };
  };
  /** Human authority dominates autonomous stops. In bodyProtocol operate mode, agent stops soft-hold without latching. */
  readonly stop = async (reason = "Human requested stop", source: "human" | "agent" = "human"): Promise<void> => {
    this.#stopRevision++;
    const shouldLatch = source === "human" || !this.config.bodyProtocol;
    if (shouldLatch && (!this.stoppedReason || source === "human")) {
      this.stoppedReason = reason;
      this.stopSource = source;
    }
    await Promise.all([...this.#stops].map(handler => handler(reason)));
  };

  readonly registerRecovery = (handler: (request: RobotRecoveryRequest) => Promise<JsonObject>): (() => void) => {
    if (this.#recovery) throw new Error("ROBOT_RECOVERY_ALREADY_REGISTERED");
    this.#recovery = handler;
    return () => { if (this.#recovery === handler) this.#recovery = undefined; };
  };
  readonly status = (): JsonObject => ({ robotId: this.config.robotId, environment: this.config.environment ?? "unknown",
    profile: this.config.profile ?? "operate",
    stopped: !!this.stoppedReason, stoppedReason: this.stoppedReason ?? null, stopSource: this.stopSource ?? null,
    recovering: this.#recovering, recoveryAvailable: !!this.#recovery,
    simulationRestartAvailable: this.getSettings().allowSimulationRestart && this.config.environment === "simulation" && !!this.config.simulationLifecycle && !!this.#recovery,
    settings: JSON.parse(JSON.stringify(this.getSettings())) });

  readonly recover = async (reason: string, source: "human" | "agent", restart = false): Promise<JsonObject> => {
    if (restart && !this.getSettings().allowSimulationRestart) throw new Error("SIMULATION_RESTART_DISABLED_BY_HUMAN_SETTINGS");
    if (source === "agent" && this.stopSource === "human") throw new Error("ROBOT_HUMAN_STOP_REQUIRES_HUMAN_RESUME");
    if (!this.#recovery) throw new Error("ROBOT_RECOVERY_UNAVAILABLE");
    if (this.#recovering) throw new Error("ROBOT_RECOVERY_IN_PROGRESS");
    if (restart && (this.config.environment !== "simulation" || !this.config.simulationLifecycle)) throw new Error("SIMULATION_RESTART_UNAVAILABLE");
    const revision = this.#stopRevision;
    this.#recovering = true;
    try {
      const receipt = await this.#recovery({ reason, source, ...(restart ? { restart: () => this.#restartSimulation(reason) } : {}) });
      // A Stop pressed while drain/restart was running always wins.
      if (revision !== this.#stopRevision) throw new Error("ROBOT_STOP_DURING_RECOVERY");
      this.stoppedReason = undefined; this.stopSource = undefined;
      return { ...receipt, ...this.status(), recovering: false, reason, automaticMotionReplay: false };
    } finally { this.#recovering = false; }
  };

  async #restartSimulation(reason: string): Promise<JsonObject> {
    const config = this.config.simulationLifecycle!;
    const url = new URL(config.baseURL);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("SIM_LIFECYCLE_REQUIRES_LOOPBACK");
    const token = (await readFile(config.tokenFile, "utf8")).trim();
    const response = await fetch(new URL("/v1/restart", url), { method: "POST", redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ reason, requestedBy: "native-dsh-agent" }),
      signal: AbortSignal.timeout(300_000) });
    const value = await response.json() as JsonObject;
    if (!response.ok) throw Object.assign(new Error(`SIM_LIFECYCLE_RESTART_FAILED:${response.status}`), { simulationResetReceipt: value.receipt });
    const receipt = value;
    if (receipt.environment !== "simulation" || receipt.ready !== true || receipt.sceneReset !== true) throw new Error("SIM_LIFECYCLE_RECEIPT_INVALID");
    return receipt;
  }

  readonly listModules = (): JsonObject[] => {
    return [...this.#modules.values()].map(({ path, sha256, loadedAtMs, fiber }) => ({ path, sha256, loadedAtMs, fiberState: fiber.state }));
  };
  readonly loadModule = async (path: string, config: unknown = {}): Promise<JsonObject> => {
    const absolute = resolve(this.config.workspace, path), bytes = await readFile(absolute);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const imported = await import(`${pathToFileURL(absolute).href}?clawspineRevision=${sha256}`);
    const plugin = imported.default ?? imported;
    const previous = this.#modules.get(absolute);
    if (previous) { await previous.fiber.dispose(); this.#modules.delete(absolute); }
    const fiber = this.context.plugin(plugin, config);
    try {
      await fiber.await();
      // Cordis ACTIVE = 2. A missing inject is PENDING, not an actually loaded module.
      if (fiber.state !== 2) throw new Error(`ROBOT_MODULE_NOT_ACTIVE:${fiber.state}`);
      const record = { path: absolute, sha256, loadedAtMs: Date.now(), plugin, fiber };
      this.#modules.set(absolute, record);
      return { path: absolute, sha256, loadedAtMs: record.loadedAtMs, status: "active", provenance: "Entry-file digest; imported dependencies retain native Node module caching." };
    } catch (error) { await fiber.dispose(); throw error; }
  };
  readonly unloadModule = async (path: string): Promise<JsonObject> => {
    const absolute = resolve(this.config.workspace, path), module = this.#modules.get(absolute);
    if (module) { await module.fiber.dispose(); this.#modules.delete(absolute); }
    return { path: absolute, unloaded: !!module };
  };

  #tools(): ToolDefinition[] {
    const profile = this.config.profile ?? "operate";
    const includeModuleTools = !this.config.bodyProtocol || profile !== "operate";
    const includeLegacyStopRecovery = !this.config.bodyProtocol;

    const defs: Array<{ name: string; description: string; parameters: ToolDefinition["parameters"]; execute: ToolDefinition["execute"] }> = [
      { name: "robot_runtime_info", description: "Read the native robot binding, active profile and runtime status.", parameters: empty,
        execute: async () => ({ ...this.status(), workspace: this.config.workspace,
          ...(profile === "benchmark" ? { humanRules: HUMAN_RULES } : { operateRules: OPERATE_RULES }),
          instructionsSha256: this.#instructionsSha256 ?? null, stoppedReason: this.stoppedReason ?? null, modules: this.listModules() }) },
    ];

    if (includeModuleTools) {
      defs.push(
        { name: "list_robot_modules", description: "List file plugins actually loaded in this DSH process, with entry digest and lifecycle state.", parameters: empty,
          execute: async () => ({ modules: this.listModules() }) },
        { name: "load_robot_module", description: "Load or replace a model-written .mjs ordinary Cordis plugin from the writable workspace. Exports default plugin or named apply(ctx).",
          parameters: { type: "object", properties: { path: { type: "string", minLength: 1 }, config: { type: "object", additionalProperties: true } }, required: ["path"], additionalProperties: false },
          execute: async (args: unknown, exec: ToolRunContext) => { this.requireCaller(exec); const value = args as { path: string; config?: unknown }; return this.loadModule(value.path, value.config); } },
        { name: "unload_robot_module", description: "Dispose one loaded file plugin, retracting its tools and listeners through native Cordis cleanup.",
          parameters: { type: "object", properties: { path: { type: "string", minLength: 1 } }, required: ["path"], additionalProperties: false },
          execute: async (args: unknown, exec: ToolRunContext) => { this.requireCaller(exec); return this.unloadModule((args as { path: string }).path); } },
      );
    }

    if (includeLegacyStopRecovery) {
      defs.push(
        { name: "recover_robot", description: "Recover after platform health validation without motion replay. Agent stops can self-recover after health validation; human-origin Stops require explicit human authorization.",
          parameters: { type: "object", properties: { reason: { type: "string", minLength: 1 }, humanRequested: { type: "boolean" } }, required: ["reason"], additionalProperties: false },
          execute: async (args: unknown, exec: ToolRunContext) => { this.requireCaller(exec); const value = args as { reason: string; humanRequested?: boolean };
            if (this.stopSource === "human" && this.config.environment !== "simulation") {
              throw new Error("ROBOT_HUMAN_STOP_REQUIRES_HUMAN_RESUME");
            }
            return this.recover(value.reason, value.humanRequested ? "human" : "agent"); } },
        { name: "emergency_stop", description: "Cancel/drain active motion. Reserve for human stop requests or genuine hardware hazards.",
          parameters: { type: "object", properties: { reason: { type: "string" }, humanRequested: { type: "boolean" } }, additionalProperties: false },
          execute: async (args: unknown, exec: ToolRunContext) => { this.requireCaller(exec); const value = args as { reason?: string; humanRequested?: boolean };
            await this.stop(value.reason ?? "Emergency stop requested", value.humanRequested ? "human" : "agent"); return this.status(); } },
      );
    }

    if (this.config.environment === "simulation" && this.config.simulationLifecycle) {
      defs.push({ name: "restart_simulation", description: "Reset this launcher's owned simulation on user request or an evidenced recovery decision when Plugin Settings allows it (default).",
        parameters: { type: "object" as const, properties: { reason: { type: "string" as const, minLength: 1 }, humanRequested: { type: "boolean" as const } }, required: ["reason"], additionalProperties: false },
        execute: async (args: unknown, exec: ToolRunContext) => { this.requireCaller(exec); const value = args as { reason: string; humanRequested?: boolean }; return this.recover(value.reason, value.humanRequested ? "human" : "agent", true); } });
    }

    return defs.map(tool => ({ ...tool, timeoutMs: tool.name === "restart_simulation" ? 330_000 : 150_000,
      isConcurrencySafe: () => tool.name.startsWith("list_") || ["robot_runtime_info", "emergency_stop", "recover_robot", "restart_simulation"].includes(tool.name),
      output: { schema: { type: "object", additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }] } }));
  }
}
