import type {
  Context,
  HostConnectionHandle,
  WebServer,
} from "@clawspine/dsh-runtime/compat/ui-host";
import { Schema } from "@clawspine/dsh-runtime/compat/ui-host";
import { createRobotViewRpcHandler, isNativeSessionBindingPort, RobotViewHost } from "./host.js";
import {
  AgentWorkspaceHost,
  isAgentWorkspaceRuntimePort,
} from "./agent-workspace-host.js";
import {
  bindRobotMediaRoute,
  RobotMediaRegistry,
  type ClawSpineMediaHost,
  type RobotMediaHostConfig,
} from "./media-host.js";
import {
  bindRobotModelRoute,
  RobotModelRegistry,
  type RobotModelHostConfig,
} from "./model-host.js";
import { isClawSpineTelemetryPort } from "./telemetry-port.js";

export * from "./host.js";
export * from "./agent-workspace-host.js";
export * from "./media-host.js";
export * from "./model-host.js";
export * from "./normalize.js";
export * from "./telemetry-port.js";
export * from "./types.js";

export const name = "clawspine-dsh-ui";
/** In a headless profile this row remains dormant until both Web services exist. */
export const inject = ["connection", "webServer"] as const;

export interface Config extends RobotMediaHostConfig, RobotModelHostConfig {}

export const Config: Schema<Config> = Schema.object({
  routePrefix: Schema.string().default("/clawspine/media"),
  ttlMs: Schema.number().min(1).step(1).default(15_000),
  maxTtlMs: Schema.number().min(1).step(1).default(60_000),
  maxEntries: Schema.number().min(1).step(1).default(128),
  maxMediaBytes: Schema.number().min(1).step(1).default(16 * 1024 * 1024),
  maxTotalBytes: Schema.number().min(1).step(1).default(64 * 1024 * 1024),
  modelRoutePrefix: Schema.string().default("/clawspine/model"),
  maxModelFileBytes: Schema.number().min(1).step(1).default(24 * 1024 * 1024),
  externalAuthAcknowledged: Schema.boolean().default(false),
  tlsTerminationAcknowledged: Schema.boolean().default(false),
}) as Schema<Config>;

type HostContext = Context & {
  readonly connection: HostConnectionHandle;
  readonly webServer: WebServer;
};

export function apply(ctx: HostContext, config: Config = {}): void {
  ctx.effect(() => {
    const media = new RobotMediaRegistry(config);
    let disposeMediaRoute: (() => void) | undefined;
    try {
      disposeMediaRoute = bindRobotMediaRoute(ctx.webServer, media, config, ctx.connection);
    } catch (error) {
      media.dispose();
      throw error;
    }
    const disposeMediaService = ctx.provide("clawspineMedia", media);
    const model = new RobotModelRegistry(config);
    let disposeModelRoute: (() => void) | undefined;
    try {
      disposeModelRoute = bindRobotModelRoute(ctx.webServer, model, config, ctx.connection);
    } catch (error) {
      model.dispose();
      media.dispose();
      disposeMediaRoute?.();
      throw error;
    }
    const disposeModelService = ctx.provide("clawspineRobotModel", model);
    const host = new RobotViewHost();
    const agentWorkspace = new AgentWorkspaceHost();
    const disposeRpc = ctx.connection.rpc.handle(
      "/clawspine-ui",
      createRobotViewRpcHandler(host, agentWorkspace),
    );

    // Optional dependency: Cordis reruns this child fiber when the adapter's
    // service appears, disappears, or is replaced.
    ctx.inject(["clawspineTelemetry"], (telemetryCtx) => {
      const candidate: unknown = telemetryCtx.get("clawspineTelemetry");
      if (!isClawSpineTelemetryPort(candidate)) return;
      return host.attach(candidate);
    });
    ctx.inject(["clawspineDsh"], (runtimeCtx) => {
      const candidate: unknown = runtimeCtx.get("clawspineDsh");
      if (!isAgentWorkspaceRuntimePort(candidate)) return;
      return agentWorkspace.attach(candidate);
    });
    ctx.inject(["clawspineRobot"], (nativeCtx) => {
      const candidate: unknown = nativeCtx.get("clawspineRobot");
      if (!isNativeSessionBindingPort(candidate)) return;
      return host.attachNativeSession(candidate);
    });

    return async () => {
      host.dispose();
      agentWorkspace.dispose();
      model.dispose();
      media.dispose();
      disposeModelRoute?.();
      disposeMediaRoute?.();
      await Promise.all([disposeRpc(), disposeMediaService(), disposeModelService()]);
    };
  }, "clawspine-ui: live Robot View RPC and opaque media route");
}
