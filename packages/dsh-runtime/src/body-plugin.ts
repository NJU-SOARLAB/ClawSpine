import type { JsonObject } from "@clawspine/core";
import type {
  ContentBlock,
  Context,
  ObjectJsonSchema,
  ToolDefinition,
  ToolRunContext,
} from "./compat/index.js";
import type NativeRobotRuntime from "./native.js";
import {
  buildOperateFactCard,
  type BodyClient,
  type BodyEvent,
  type BodyImageFrame,
  type BodyManifest,
  type BodyState,
  type SkillSpec,
} from "./body-protocol.js";
import { RobotEventBridge, type WaitInterruptEvent } from "./event-bridge.js";

const MIN_WAIT_MS = 2_000;
const MAX_WAIT_MS = 180_000;

export interface MountBodyPluginOptions {
  readonly ctx: Context;
  readonly robot: NativeRobotRuntime;
  readonly client: BodyClient;
  readonly extraPromptNotes?: string;
}

export interface MountedBodyPlugin {
  readonly manifest: BodyManifest;
  readonly bridge: RobotEventBridge;
  readonly getLatestState: () => BodyState | undefined;
  dispose(): Promise<void>;
}

/**
 * Universal thin Manifest-driven Embodied Plugin shared across dual-arm and mobile robots.
 * Generates the model-visible tool surface (`look`, `check`, `<skill>`, `cancel_goal`, `stop`,
 * `watch`, `unwatch`, `wait`, `resume`) directly from the Body Daemon's Manifest, wires bounded-wait
 * with wait-unblock decoupling, and attaches the DSH native EventBridge.
 */
export async function mountBodyPlugin(options: MountBodyPluginOptions): Promise<MountedBodyPlugin> {
  const { ctx, robot, client, extraPromptNotes } = options;
  await robot.ready;

  const manifest = await client.manifest();
  let latestState: BodyState | undefined = await client.state();
  const disposers: Array<() => void> = [];
  const activeGoalIdsByTurn = new Set<string>();
  const eventWaiters = new Set<(event: BodyEvent) => void>();

  const saveFrame = async (frame: BodyImageFrame): Promise<ContentBlock | undefined> => {
    const ext = frame.mediaType === "image/png" ? "png" : frame.mediaType === "image/webp" ? "webp" : "jpg";
    const attachments = (ctx as Context & {
      attachments?: { saveImage(input: { data: Buffer; mediaType: string; name: string }): Promise<unknown> };
    }).attachments;
    if (!attachments) return undefined;
    const attachment = await attachments.saveImage({
      data: frame.bytes,
      mediaType: frame.mediaType,
      name: `${manifest.robotId}-${frame.camera}.${ext}`,
    });
    return { type: "image", attachment } as ContentBlock;
  };

  const bridge = new RobotEventBridge({
    ctx,
    getLatestState: () => latestState,
    onFastStop: async reason => {
      latestState = await client.stop({ reason, hard: true, source: "human" });
      await robot.pauseByHuman(reason);
    },
    saveEventImage: async event => (event.image ? saveFrame(event.image) : undefined),
  });

  // Subscribe to daemon event stream and bridge into DSH native inbox.
  disposers.push(
    client.subscribe(event => {
      latestState = event.state;
      if (
        event.goalId &&
        (event.type === "goal.completed" ||
          event.type === "goal.failed" ||
          event.type === "goal.preempted" ||
          event.type === "goal.held")
      ) {
        activeGoalIdsByTurn.delete(event.goalId);
      }
      for (const waiter of [...eventWaiters]) {
        try {
          waiter(event);
        } catch {
          /* ignore */
        }
      }
      void bridge.publish(event);
    }),
  );

  // Inject concise operate fact card derived from live Manifest.
  const factCard = buildOperateFactCard(manifest, extraPromptNotes);
  robot.setManifestFactCard(factCard);

  // Wire NativeRobotRuntime stop & recovery hooks directly to the Body Daemon.
  disposers.push(
    robot.registerStop(async reason => {
      const hard = robot.stopSource === "human";
      latestState = await client.stop({ reason, hard, source: hard ? "human" : "agent" });
    }),
  );
  disposers.push(
    robot.registerRecovery(async req => {
      latestState = await client.resume({
        authorizedByHuman: req.source === "human",
        reason: req.reason,
      });
      return { state: latestState as unknown as JsonObject, resourceReleased: true };
    }),
  );

  const renderOutput = {
    schema: { type: "object", additionalProperties: true } as ObjectJsonSchema,
    render: (_args: unknown, value: unknown): ContentBlock[] => {
      const record = (value ?? {}) as { images?: ContentBlock[]; [key: string]: unknown };
      const { images, ...rest } = record;
      return [{ type: "text", text: JSON.stringify(rest) }, ...(Array.isArray(images) ? images : [])];
    },
  };

  const registerTool = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    execute: (args: JsonObject, exec: ToolRunContext) => Promise<unknown>,
    opts: { timeoutMs?: number; concurrencySafe?: boolean } = {},
  ) => {
    const def: ToolDefinition = {
      name,
      description,
      parameters,
      timeoutMs: opts.timeoutMs ?? 60_000,
      isConcurrencySafe: () => opts.concurrencySafe === true,
      output: renderOutput,
      execute: async (rawArgs, exec) => {
        robot.requireCaller(exec);
        if (exec.agent) bridge.attachAgent(exec.agent);
        return execute((rawArgs ?? {}) as JsonObject, exec);
      },
    };
    disposers.push(ctx.tools.register(def));
  };

  // 1. look(camera?, find?)
  registerTool(
    "look",
    "Capture fresh camera image(s) with compact live robot state summary and optional 3D target localization in base frame.",
    {
      type: "object",
      properties: {
        camera: {
          type: "string",
          ...(manifest.cameras.length ? { enum: [...manifest.cameras] } : {}),
          description: "Camera stream to read; omit for primary view.",
        },
        find: {
          type: "string",
          minLength: 1,
          description: "Optional semantic target label to localize in base coordinates.",
        },
      },
      additionalProperties: false,
    },
    async args => {
      const res = await client.look({
        ...(typeof args.camera === "string" ? { camera: args.camera } : {}),
        ...(typeof args.find === "string" ? { find: args.find } : {}),
      });
      latestState = res.state;
      const images: ContentBlock[] = [];
      for (const frame of res.images ?? []) {
        const block = await saveFrame(frame);
        if (block) images.push(block);
      }
      return {
        state: res.state,
        ...(res.targetPointBase ? { targetPointBase: res.targetPointBase } : {}),
        ...(res.details ? { details: res.details } : {}),
        images,
      };
    },
    { concurrencySafe: true, timeoutMs: 30_000 },
  );

  // 2. check(plan)
  registerTool(
    "check",
    "Dry-run a motion or skill plan against the deterministic L1 envelope and kinematics. Returns reachability, min clearance, estimated duration, and any violations without moving hardware.",
    {
      type: "object",
      properties: {
        skill: { type: "string", minLength: 1 },
        params: { type: "object", additionalProperties: true },
      },
      required: ["skill", "params"],
      additionalProperties: false,
    },
    async args => {
      const result = await client.check(args);
      return { ...result, state: latestState };
    },
    { concurrencySafe: true, timeoutMs: 20_000 },
  );

  // 3. Dynamic manifest skills (<skill>) with bounded-wait + wait-unblock decoupling
  for (const skill of manifest.skills) {
    registerSkillTool(skill);
  }

  function registerSkillTool(skill: SkillSpec) {
    const rawProps = (skill.params.properties && typeof skill.params.properties === "object"
      ? skill.params.properties
      : {}) as Record<string, unknown>;
    const rawRequired = Array.isArray(skill.params.required) ? skill.params.required : undefined;
    const properties: Record<string, unknown> = {
      ...rawProps,
      waitMs: {
        type: "integer",
        minimum: MIN_WAIT_MS,
        maximum: MAX_WAIT_MS,
        description: `Bounded wait duration in ms before returning a background handle (default ${skill.defaultWaitMs} ms).`,
      },
    };
    const schema: Record<string, unknown> = {
      type: "object",
      properties,
      ...(rawRequired ? { required: [...rawRequired] } : {}),
      additionalProperties: false,
    };

    registerTool(
      skill.name,
      `${skill.description} [resources: ${skill.resources.join(", ")}; defaultWaitMs: ${skill.defaultWaitMs}]`,
      schema,
      async (args, exec) => {
        const { waitMs: rawWait, ...skillParams } = args;
        const requestedWait =
          typeof rawWait === "number" && Number.isFinite(rawWait)
            ? Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, Math.round(rawWait)))
            : Math.max(MIN_WAIT_MS, skill.defaultWaitMs);

        // Enforce human pause/hard fault gate; HOLD auto-clears inside daemon on healthy startGoal.
        robot.assertActuationAllowed();

        const goal = await client.startGoal(skill.name, skillParams);
        bridge.markGoalTransition(goal.id, goal.epoch, false);
        activeGoalIdsByTurn.add(goal.id);

        // Decouple tool-wait unblock from physical goal cancellation.
        const waitController = new AbortController();
        let attentionInterrupt: WaitInterruptEvent | undefined;
        let turnCancelled = false;

        const onTurnAbort = () => {
          turnCancelled = true;
          waitController.abort();
        };
        exec.signal.addEventListener("abort", onTurnAbort, { once: true });

        const agentId = exec.agent ? String(exec.agent.id) : undefined;
        const offInterrupt = agentId
          ? bridge.onWaitInterrupt(agentId, ev => {
              if (!attentionInterrupt) {
                attentionInterrupt = ev;
                waitController.abort();
              }
            })
          : () => {};

        try {
          const outcome = await client.awaitGoal(goal.id, requestedWait, waitController.signal);
          latestState = outcome.state;

          if (turnCancelled) {
            // Turn itself was cancelled (agent.cancel) -> soft-hold the owned goal cleanly.
            latestState = await client.cancelGoal(goal.id);
            activeGoalIdsByTurn.delete(goal.id);
            return {
              goalId: goal.id,
              skill: skill.name,
              status: "held",
              waitEndedBy: "cancelled",
              state: latestState,
            };
          }

          if (attentionInterrupt && (outcome.goal.status === "running" || outcome.goal.status === "accepted")) {
            // Unblock wait immediately while physical goal follows onAttention ("continue" | "slow").
            latestState = await client.attention(goal.id, skill.onAttention);
            return {
              goalId: goal.id,
              skill: skill.name,
              epoch: goal.epoch,
              status: "running",
              waitEndedBy: "attention",
              attentionPolicyApplied: skill.onAttention,
              attentionReason: attentionInterrupt.detail,
              state: latestState,
            };
          }

          const terminal =
            outcome.goal.status === "succeeded" ||
            outcome.goal.status === "failed" ||
            outcome.goal.status === "preempted" ||
            outcome.goal.status === "held";
          if (terminal) {
            bridge.markGoalTransition(goal.id, outcome.goal.epoch, true);
            activeGoalIdsByTurn.delete(goal.id);
          }

          const images: ContentBlock[] = [];
          if (outcome.image) {
            const block = await saveFrame(outcome.image);
            if (block) images.push(block);
          }
          return {
            goalId: goal.id,
            skill: skill.name,
            epoch: outcome.goal.epoch,
            status: outcome.goal.status,
            waitEndedBy: outcome.waitEndedBy,
            ...(outcome.goal.result ? { result: outcome.goal.result } : {}),
            ...(outcome.goal.error ? { error: outcome.goal.error } : {}),
            state: outcome.state,
            images,
          };
        } finally {
          exec.signal.removeEventListener("abort", onTurnAbort);
          offInterrupt();
        }
      },
      { timeoutMs: Math.max(60_000, skill.defaultWaitMs + 30_000) },
    );
  }

  // 4. cancel_goal(goalId)
  registerTool(
    "cancel_goal",
    "Cancel one running background Goal and smoothly soft-hold its resources without latching stop.",
    {
      type: "object",
      properties: { goalId: { type: "string", minLength: 1 } },
      required: ["goalId"],
      additionalProperties: false,
    },
    async args => {
      const goalId = String(args.goalId);
      latestState = await client.cancelGoal(goalId);
      activeGoalIdsByTurn.delete(goalId);
      return { goalId, status: "held", state: latestState };
    },
    { concurrencySafe: true },
  );

  // 5. stop(scope?) — agent stop enters HOLD (never latches!)
  registerTool(
    "stop",
    "Soft-hold active motion on the specified resources (or all resources). Enters HOLD without latching; your next motion command resumes automatically.",
    {
      type: "object",
      properties: {
        scope: { type: "array", items: { type: "string", minLength: 1 } },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
    async args => {
      latestState = await client.stop({
        ...(Array.isArray(args.scope) ? { scope: args.scope.map(String) } : {}),
        reason: typeof args.reason === "string" ? args.reason : "Agent requested soft hold",
        hard: false,
        source: "agent",
      });
      return { status: "held", state: latestState };
    },
    { concurrencySafe: true },
  );

  // 6. watch(spec) / unwatch(id)
  registerTool(
    "watch",
    "Register a signal condition evaluated inside the Body Daemon. Optional local `do: 'hold' | 'slow'` executes in <10ms before delivering the semantic event.",
    {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        when: { type: "string", minLength: 1, description: "Signal expression, e.g. 'arm2.gripper.effortNm > 0.3'" },
        forMs: { type: "integer", minimum: 0, maximum: 60000 },
        once: { type: "boolean" },
        ttlMs: { type: "integer", minimum: 1000, maximum: 600000 },
        do: { type: "string", enum: ["hold", "slow"] },
      },
      required: ["id", "when"],
      additionalProperties: false,
    },
    async args => {
      const res = await client.watch({
        id: String(args.id),
        when: String(args.when),
        ...(typeof args.forMs === "number" ? { forMs: args.forMs } : {}),
        ...(typeof args.once === "boolean" ? { once: args.once } : {}),
        ...(typeof args.ttlMs === "number" ? { ttlMs: args.ttlMs } : {}),
        ...(args.do === "hold" || args.do === "slow" ? { do: args.do } : {}),
      });
      return { ...res, state: latestState };
    },
    { concurrencySafe: true },
  );

  registerTool(
    "unwatch",
    "Remove a registered signal watch by id.",
    {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false,
    },
    async args => ({ ...(await client.unwatch(String(args.id))), state: latestState }),
    { concurrencySafe: true },
  );

  // 7. wait(until?, timeoutMs)
  registerTool(
    "wait",
    "Yield in-turn until a matching robot event arrives, a user message arrives, or timeout elapses.",
    {
      type: "object",
      properties: {
        until: { type: "string", description: "Optional event type or goalId to wait for." },
        timeoutMs: { type: "integer", minimum: 100, maximum: 120000 },
      },
      required: ["timeoutMs"],
      additionalProperties: false,
    },
    async (args, exec) => {
      const until = typeof args.until === "string" ? args.until : undefined;
      const timeoutMs = Number(args.timeoutMs);
      const agentId = exec.agent ? String(exec.agent.id) : undefined;

      return await new Promise<unknown>(resolve => {
        let settled = false;
        const finish = (value: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          eventWaiters.delete(onEvent);
          offInterrupt();
          exec.signal.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onEvent = (event: BodyEvent) => {
          if (!until || event.type === until || event.goalId === until) {
            finish({ wokeBy: "event", event: { type: event.type, goalId: event.goalId, facts: event.facts }, state: event.state });
          }
        };
        const onAbort = () => finish({ wokeBy: "aborted", state: latestState });
        const offInterrupt = agentId
          ? bridge.onWaitInterrupt(agentId, ev => finish({ wokeBy: ev.reason, detail: ev.detail, state: latestState }))
          : () => {};
        const timer = setTimeout(() => finish({ wokeBy: "timeout", state: latestState }), timeoutMs);
        eventWaiters.add(onEvent);
        exec.signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    { timeoutMs: 130_000 },
  );

  // 8. resume() — zero arguments! Authority minted by human channel, safety verified by daemon predicate.
  registerTool(
    "resume",
    "Resume from HOLD, PAUSED, or a clearable FAULT. Takes no arguments: human resume authority is minted automatically from the user message channel, and hardware safety predicates are checked by the Body Daemon.",
    { type: "object", properties: {}, additionalProperties: false },
    async (_args, exec) => {
      latestState = await client.state();
      if (latestState.mode === "READY" && !robot.stoppedReason) {
        return { resumed: true, state: latestState };
      }
      if (latestState.mode === "HOLD" && !robot.isHumanLatched()) {
        latestState = await client.resume({ authorizedByHuman: false, reason: "Auto-clear HOLD" });
        robot.clearSoftHold();
        return { resumed: true, state: latestState };
      }
      if (latestState.mode === "FAULT" && !latestState.fault?.clearable) {
        throw new Error(
          `Hardware FAULT cannot be cleared by software: ${latestState.fault?.reason ?? "unknown"}. ${latestState.fault?.needs ?? "Resolve the physical hardware condition first."}`,
        );
      }
      const agentId = exec.agent ? String(exec.agent.id) : undefined;
      const authorized = agentId ? bridge.consumeHumanResumeToken(agentId) : false;
      if (!authorized) {
        throw new Error(
          "Resume requires an explicit message from the human user in this turn (or the UI Resume button).",
        );
      }
      latestState = await client.resume({ authorizedByHuman: true, reason: "Channel-authorized human resume" });
      robot.clearHumanLatchAfterVerifiedResume();
      return { resumed: true, state: latestState };
    },
    { concurrencySafe: true },
  );

  return {
    manifest,
    bridge,
    getLatestState: () => latestState,
    async dispose() {
      bridge.dispose();
      for (const off of disposers.reverse()) off();
      disposers.length = 0;
      await client.dispose?.();
    },
  };
}
