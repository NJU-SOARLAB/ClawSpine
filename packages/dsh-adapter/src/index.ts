import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import type { MissionDomainStore } from "@clawspine/core";
import { type Context } from "@clawspine/dsh-runtime/compat";
import { ClawSpineAgentsService } from "./agents.js";
import { Config, resolveConfig, type Config as AdapterConfig } from "./config.js";
import { ClawSpineEventsService } from "./events.js";
import { ClawSpineRuntimeService } from "./runtime.js";
import { MissionStoreFacade } from "./mission-store.js";
import { ClawSpineSafetyService } from "./safety.js";
import { ClawSpineTelemetryService } from "./telemetry.js";
import { ClawSpineToolsService } from "./tools.js";

export * from "./agents.js";
export * from "./config.js";
export * from "./events.js";
export * from "./runtime.js";
export * from "./request-dispatcher.js";
export * from "./mission-store.js";
export * from "./safety.js";
export * from "./telemetry.js";
export * from "./tools.js";
export * from "./verdict.js";

export const name = "clawspine-dsh-adapter";
export { Config };

declare module "@clawspine/dsh-runtime/compat" {
  interface ClawSpineCordisContextServices {
    clawspineRuntime: ClawSpineRuntimeService;
    clawspineTools: ClawSpineToolsService;
    clawspineEvents: ClawSpineEventsService;
    clawspineSafety: ClawSpineSafetyService;
    clawspineAgents: ClawSpineAgentsService;
    /** Host-owned durable authority. The adapter never creates an in-memory fallback. */
    clawspineMissionStore?: MissionDomainStore;
  }
}

/** Cordis composition root. DSH remains the sole owner of agent/model loops. */
export default class ClawSpineDshAdapter extends ClawSpineRuntimeService {
  static inject = ["clawspineDsh", "tools", "attachments"];
  static Config = Config;

  readonly telemetry: ClawSpineTelemetryService;
  readonly agents: ClawSpineAgentsService;
  readonly safety: ClawSpineSafetyService;
  readonly events: ClawSpineEventsService;
  readonly tools: ClawSpineToolsService;
  readonly missions: MissionStoreFacade | undefined;

  constructor(ctx: Context, input: AdapterConfig = {}) {
    const config = resolveConfig(input);
    const dshRuntime = ctx.clawspineDsh as ClawSpineDshRuntime;
    const missionStore = ctx.get("clawspineMissionStore");
    if (config.agents.some(({ pluginId }) => pluginId === "mission-agent")
      && missionStore === undefined) {
      throw new Error(
        "MISSION_STORE_UNAVAILABLE: configuring mission-agent requires a host-owned durable clawspineMissionStore provider",
      );
    }
    super(ctx, config, (pluginId) => dshRuntime.agentPlugins.get(pluginId)?.subscriptions);
    this.missions = missionStore === undefined ? undefined : new MissionStoreFacade(missionStore);
    this.telemetry = new ClawSpineTelemetryService(ctx);
    this.agents = new ClawSpineAgentsService(ctx, dshRuntime, this, config);
    this.safety = new ClawSpineSafetyService(ctx, this, this.agents, this.telemetry, config);
    this.events = new ClawSpineEventsService(
      ctx,
      this,
      this.agents,
      this.safety,
      this.telemetry,
      config,
      this.missions,
    );
    this.tools = new ClawSpineToolsService(
      ctx,
      dshRuntime,
      this,
      this.agents,
      this.safety,
      this.events,
      config,
      this.missions,
    );

    const disposeReady = this.onReady((connection) => {
      this.safety.markConnectionHealthy(connection.robotId, connection.pluginId);
    });
    const disposeRuntimeHealth = this.onHealthFailure((failure) => this.safety.notifyHealthFailure(
      failure.connection.robotId,
      failure.kind,
      failure.reason,
    ));
    const disposeAgentHealth = this.agents.onHealthFailure((failure) => this.safety.notifyHealthFailure(
      failure.robotId,
      failure.kind,
      failure.reason,
    ));
    const disposeAgentOpen = this.agents.onOpen((view) => {
      this.safety.markAgentHealthy(view.robotId);
    });

    ctx.effect(async () => {
      await this.start();
      await this.agents.start();
      return async () => {
        disposeAgentHealth();
        disposeAgentOpen();
        disposeRuntimeHealth();
        disposeReady();
        this.tools.dispose();
        await this.events.dispose();
        await this.agents.dispose();
        this.safety.dispose();
        this.telemetry.dispose();
        await this.dispose();
      };
    }, "clawspine-dsh-adapter-lifecycle");
  }
}
