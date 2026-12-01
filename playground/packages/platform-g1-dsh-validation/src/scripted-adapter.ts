import { randomUUID } from "node:crypto";
import {
  CallId,
  LlmAdapter,
  type GenerateOptions,
  type StreamChunk,
} from "@clawspine/dsh-runtime/compat/agent-loop";

export const VALIDATION_PROVIDER = "clawspine-validation-offline";
export const VALIDATION_MODEL = "scripted-g1-v1";
export const OPERATOR_TOOL = "run_navigation_validation";
export const MISSION_OPERATOR_TOOL = "submit_mission";

export interface NavigationCommand {
  readonly x: number;
  readonly y: number;
  /** Relative turn in degrees. */
  readonly turn: number;
}

interface InvocationEnvelope {
  readonly runId: string;
  readonly args: Record<string, unknown>;
}

interface MessageLike {
  readonly role?: unknown;
  readonly source?: {
    readonly kind?: unknown;
    /** rc.6 runtime-context messages use form=snapshot. */
    readonly form?: unknown;
  };
  readonly content?: readonly BlockLike[];
}

interface BlockLike {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly id?: unknown;
  readonly name?: unknown;
  readonly arguments?: unknown;
  readonly toolCallId?: unknown;
  readonly isError?: unknown;
  readonly content?: readonly BlockLike[];
}

interface TurnState {
  readonly text: string;
  readonly invocation?: InvocationEnvelope;
  readonly calls: readonly string[];
  readonly results: readonly Readonly<{ name: string; isError: boolean; value?: unknown }>[];
}

/**
 * Deterministic validation adapter. It never performs network or credential
 * lookup and derives every next action from the durable DSH turn history.
 */
export class ValidationScriptedAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: "ClawSpine offline validation" };
  }

  override async listModels(provider: string) {
    return [{
      provider,
      id: VALIDATION_MODEL,
      name: "Scripted G1 validation v1",
      inputModalities: ["text", "image"] as const,
    }];
  }

  override async resolveModel(provider: string, model: string) {
    if (provider !== VALIDATION_PROVIDER || model !== VALIDATION_MODEL) {
      throw new Error(`unknown validation model ${provider}/${model}`);
    }
    return {
      provider,
      id: model,
      name: "Scripted G1 validation v1",
      inputModalities: ["text", "image"] as const,
      context: { contextWindow: 32_768 },
    };
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    const tools = new Set((options.tools ?? []).map(({ name }) => name));
    const turn = inspectTurn(options.messages as readonly MessageLike[]);
    let chunks: readonly StreamChunk[];
    // rc.6 also uses the selected adapter for auxiliary no-tool requests such
    // as a Session title. Treat those as UI metadata, not as an unsupported
    // Agent composition, so a successful Mission does not receive an alarming
    // "no script" title in the native Session list.
    if (tools.size === 0) chunks = textChunks("ClawSpine Agent 会话");
    else if (tools.has(OPERATOR_TOOL)) chunks = this.#operator(turn);
    else if (tools.has(MISSION_OPERATOR_TOOL)) chunks = this.#missionOperator(turn);
    else if (tools.has("mission_commit")) chunks = this.#mission(turn);
    else if (tools.has("safety_verdict")) chunks = this.#safeguard(turn);
    else if (tools.has("navigation_complete")) chunks = this.#navigation(turn);
    else chunks = textChunks("Offline validation adapter has no script for this Agent composition.");
    for (const chunk of chunks) {
      options.signal?.throwIfAborted();
      yield chunk;
    }
  }

  #operator(turn: TurnState): readonly StreamChunk[] {
    if (turn.calls.includes(OPERATOR_TOOL)) {
      const last = [...turn.results].reverse().find(({ name }) => name === OPERATOR_TOOL);
      return textChunks(last?.isError === true
        ? "导航验证执行失败；请查看工具结果与原子结果文件。"
        : "导航验证已完成；结果已写入原子 JSON，可继续在本会话下发命令。");
    }
    try {
      return toolCallChunks(OPERATOR_TOOL, parseNavigationCommand(turn.text));
    } catch (error) {
      return textChunks(
        `命令格式错误：${errorMessage(error)}。请发送：导航验证 x=0.25 y=0 turn=15（turn 单位为度）。`,
      );
    }
  }

  #missionOperator(turn: TurnState): readonly StreamChunk[] {
    if (turn.calls.includes(MISSION_OPERATOR_TOOL)) {
      const result = lastResult(turn, MISSION_OPERATOR_TOOL);
      const value = result?.value ?? null;
      return textChunks([
        result?.isError === true ? "Mission 提交失败（结构化工具结果）：" : "Mission 提交完成（结构化工具结果）：",
        JSON.stringify(value, null, 2),
      ].join("\n"));
    }
    const objective = parseMissionObjective(turn.text);
    if (objective === undefined) {
      return textChunks(
        "Mission Operator 咨询模式：我可以解释任务状态；只有明确发送“执行任务：<目标>”或直接的机器人动作命令时，才会调用 submit_mission。",
      );
    }
    return toolCallChunks(MISSION_OPERATOR_TOOL, { objective });
  }

  #mission(turn: TurnState): readonly StreamChunk[] {
    if (turn.invocation === undefined) {
      return textChunks(
        "Mission Agent 咨询模式：当前没有活动的强类型 Mission invocation；我可以解释规划，但不会调用 HR proxy 或提交 mission_commit。",
      );
    }
    const invocation = requireInvocation(turn);
    const objective = missionObjective(invocation);
    if (objective === undefined) {
      return missionCommit(invocation.runId, "failed", "mission objective is missing or invalid");
    }

    if (!turn.calls.includes("read_mission_state")) {
      return toolCallChunks("read_mission_state", { missionRunId: invocation.runId });
    }
    const durable = lastResult(turn, "read_mission_state");
    if (durable?.isError === true) {
      return missionCommit(invocation.runId, "failed", "durable mission state read failed");
    }
    const record = missionRecord(durable?.value);
    if (record === undefined || record.missionRunId !== invocation.runId) {
      return missionCommit(invocation.runId, "failed", "durable mission state is missing or mismatched");
    }

    if (!turn.calls.includes("invoke_hr_safeguard")) {
      return toolCallChunks("invoke_hr_safeguard", {
        missionRunId: invocation.runId,
        parentRunId: invocation.runId,
        objective,
      });
    }
    const safety = lastResult(turn, "invoke_hr_safeguard");
    if (safety?.isError === true) {
      return missionCommit(invocation.runId, "blocked", "Safeguard HR proxy failed; mission denied fail-closed");
    }
    const verdict = safetyVerdict(safety?.value);
    if (verdict === undefined) {
      return missionCommit(invocation.runId, "blocked", "Safeguard HR returned an invalid verdict; mission denied fail-closed");
    }
    if (verdict.verdict !== "allow") {
      return missionCommit(
        invocation.runId,
        "blocked",
        `Safeguard HR ${verdict.verdict}: ${verdict.reason}`,
      );
    }

    if (!isNavigationObjective(objective)) {
      return missionCommit(
        invocation.runId,
        "completed",
        "offline validation completed the non-navigation mission after Safeguard approval",
      );
    }
    const navigation = missionNavigationCommand(invocation, objective);
    if (navigation === undefined) {
      return missionCommit(
        invocation.runId,
        "failed",
        "navigation objective requires explicit bounded x, y, and turn values",
      );
    }
    if (!turn.calls.includes("invoke_hr_navigation")) {
      return toolCallChunks("invoke_hr_navigation", {
        missionRunId: invocation.runId,
        parentRunId: invocation.runId,
        objective,
        ...navigation,
      });
    }
    const navigationResult = lastResult(turn, "invoke_hr_navigation");
    if (navigationResult?.isError === true) {
      return missionCommit(invocation.runId, "failed", "Navigation HR proxy failed");
    }
    const terminal = navigationTerminal(navigationResult?.value);
    if (terminal === undefined) {
      return missionCommit(invocation.runId, "failed", "Navigation HR returned an invalid terminal result");
    }
    if (terminal.status !== "arrived") {
      return missionCommit(
        invocation.runId,
        "blocked",
        `Navigation HR ${terminal.status}: ${terminal.reason}`,
      );
    }
    return missionCommit(
      invocation.runId,
      "completed",
      `Navigation HR arrived: ${terminal.reason}`,
    );
  }

  #safeguard(turn: TurnState): readonly StreamChunk[] {
    if (turn.invocation === undefined) {
      return textChunks(
        "Safeguard HR 咨询模式：当前没有活动的安全审计；我可以解释安全状态，但不会提交 verdict 或调用机器人工具。",
      );
    }
    const invocation = requireInvocation(turn);
    const evidence = objectValue(invocation.args.sensorEvidence);
    const topicHealth = objectValue(evidence?.topicHealth);
    const allow = evidence !== undefined && topicHealth?.healthy !== false;
    return toolCallChunks("safety_verdict", {
      auditId: invocation.runId,
      verdict: allow ? "allow" : "block",
      reason: allow
        ? "offline validation host evidence is healthy"
        : "offline validation host evidence is missing or unhealthy",
      risk: allow ? "low" : "high",
    });
  }

  #navigation(turn: TurnState): readonly StreamChunk[] {
    if (turn.invocation === undefined) {
      return textChunks(
        "Navigation HR 咨询模式：当前没有活动的导航任务；我可以解释路径与传感器状态，但不会调用 walk、turn 或其他机器人工具。",
      );
    }
    const invocation = requireInvocation(turn);
    const command = commandFromInvocation(invocation);
    const plan = [
      { name: "read_camera", args: {} },
      { name: "read_depth", args: {} },
      { name: "read_pose", args: {} },
      ...(Math.hypot(command.x, command.y) < 1e-9
        ? []
        : [{ name: "walk", args: { x: command.x, y: command.y, speed: 0.8 } }]),
      ...(Math.abs(command.turn) < 1e-9
        ? []
        : [{ name: "turn", args: { angle: command.turn, mode: "relative", speed: 0.8 } }]),
      { name: "read_pose", args: {} },
      // Refresh terminal media after motion so Robot View/result verification
      // never relies on an origin frame nearing its TTL.
      { name: "read_camera", args: {} },
      { name: "read_depth", args: {} },
    ] as const;

    const failed = turn.results.find(({ isError }) => isError);
    if (failed !== undefined) {
      return toolCallChunks("navigation_complete", {
        runId: invocation.runId,
        status: "blocked",
        finalPose: finalPose(turn),
        reason: `validation tool ${failed.name} failed`,
      });
    }
    const incompleteMotion = turn.results.find(({ name, value }) =>
      (name === "walk" || name === "turn")
      && (value === null || typeof value !== "object"
        || (value as { reached?: unknown }).reached !== true));
    if (incompleteMotion !== undefined) {
      return toolCallChunks("navigation_complete", {
        runId: invocation.runId,
        status: "blocked",
        finalPose: finalPose(turn),
        reason: `validation motion ${incompleteMotion.name} did not reach its target`,
      });
    }
    if (turn.calls.length < plan.length) {
      const next = plan[turn.calls.length]!;
      return toolCallChunks(next.name, next.args);
    }
    return toolCallChunks("navigation_complete", {
      runId: invocation.runId,
      status: "arrived",
      finalPose: finalPose(turn),
      reason: "offline scripted body-relative walk, relative turn, and terminal perception refresh completed",
    });
  }
}

export function formatNavigationCommand(command: NavigationCommand): string {
  validateNavigationCommand(command);
  return `导航验证 x=${command.x} y=${command.y} turn=${command.turn}`;
}

export function parseNavigationCommand(text: string): NavigationCommand {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return validateNavigationCommand({
      x: parsed.x as number,
      y: parsed.y as number,
      turn: parsed.turn as number,
    });
  }
  if (!/(导航验证|navigation\s+validation)/iu.test(trimmed)) {
    throw new TypeError("命令必须以“导航验证”开头");
  }
  const field = (name: string): number => {
    const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(-?(?:\\d+(?:\\.\\d*)?|\\.\\d+))(?=\\s|$)`, "iu")
      .exec(trimmed);
    if (match?.[1] === undefined) throw new TypeError(`缺少 ${name}=<number>`);
    return Number(match[1]);
  };
  return validateNavigationCommand({ x: field("x"), y: field("y"), turn: field("turn") });
}

/**
 * Parse only an explicit operator instruction. Questions and status discussion
 * intentionally return undefined so the one-tool Mission ingress stays idle.
 */
export function parseMissionObjective(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { objective?: unknown };
      return validObjective(parsed.objective);
    } catch {
      return undefined;
    }
  }
  if (/[?？]\s*$/u.test(trimmed) || /(?:如何|什么|为什么|是否|能否|可否|怎么样|状态)/u.test(trimmed)) {
    return undefined;
  }
  const labelled = /^(?:请\s*)?(?:开始|启动|执行|运行|下发|提交)(?:\s*(?:一个|这项|以下))?\s*(?:任务|mission)?\s*[:：]?\s*(.+)$/iu.exec(trimmed)
    ?? /^(?:任务|mission)?\s*目标\s*[:：]\s*(.+)$/iu.exec(trimmed)
    ?? /^(?:请\s*)?(?:让|命令)\s*机器人\s*(.+)$/u.exec(trimmed);
  if (labelled?.[1] !== undefined) return validObjective(labelled[1]);
  if (/^(?:请\s*)?(?:导航|前往|移动|走到|转向|巡航|巡检|回到|返回|停靠|对接|检查|寻找|抓取|搬运)/u.test(trimmed)) {
    return validObjective(trimmed.replace(/^请\s*/u, ""));
  }
  return undefined;
}

function validObjective(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  const value = input.trim();
  if (value === "" || value.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value;
}

function missionObjective(invocation: InvocationEnvelope): string | undefined {
  return validObjective(invocation.args.objective);
}

function isNavigationObjective(objective: string): boolean {
  return /(?:导航|前往|移动|走到|转向|巡航|回到|返回|停靠|对接|navigate|navigation|walk|turn|go\s+to)/iu
    .test(objective);
}

function missionNavigationCommand(
  invocation: InvocationEnvelope,
  objective: string,
): NavigationCommand | undefined {
  const context = objectValue(invocation.args.context);
  const nested = objectValue(context?.navigation);
  for (const candidate of [invocation.args, context, nested]) {
    if (candidate === undefined) continue;
    if (typeof candidate.x === "number"
      && typeof candidate.y === "number"
      && typeof candidate.turn === "number") {
      try {
        return validateNavigationCommand({ x: candidate.x, y: candidate.y, turn: candidate.turn });
      } catch {
        return undefined;
      }
    }
  }
  const field = (name: string): number | undefined => {
    const match = new RegExp(`${name}\\s*=\\s*(-?(?:\\d+(?:\\.\\d*)?|\\.\\d+))`, "iu").exec(objective);
    return match?.[1] === undefined ? undefined : Number(match[1]);
  };
  const x = field("x");
  const y = field("y");
  const turn = field("turn");
  if (x === undefined || y === undefined || turn === undefined) return undefined;
  try {
    return validateNavigationCommand({ x, y, turn });
  } catch {
    return undefined;
  }
}

function lastResult(turn: TurnState, name: string): TurnState["results"][number] | undefined {
  return [...turn.results].reverse().find((result) => result.name === name);
}

function canonicalValue(value: unknown): unknown {
  const object = objectValue(value);
  return object !== undefined && "canonical" in object ? object.canonical : value;
}

function missionRecord(value: unknown): Record<string, unknown> | undefined {
  const root = objectValue(canonicalValue(value));
  const mission = objectValue(root?.mission);
  return mission;
}

function safetyVerdict(value: unknown): { verdict: "allow" | "block" | "emergency"; reason: string } | undefined {
  const root = objectValue(canonicalValue(value));
  if ((root?.verdict !== "allow" && root?.verdict !== "block" && root?.verdict !== "emergency")
    || typeof root.reason !== "string") return undefined;
  return { verdict: root.verdict, reason: root.reason };
}

function navigationTerminal(value: unknown): {
  status: "arrived" | "blocked" | "failed";
  reason: string;
} | undefined {
  const root = objectValue(canonicalValue(value));
  if ((root?.status !== "arrived" && root?.status !== "blocked" && root?.status !== "failed")
    || typeof root.reason !== "string") return undefined;
  return { status: root.status, reason: root.reason };
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function missionCommit(
  missionRunId: string,
  state: "completed" | "blocked" | "failed",
  summary: string,
): readonly StreamChunk[] {
  return toolCallChunks("mission_commit", { missionRunId, state, summary });
}

function validateNavigationCommand(command: NavigationCommand): NavigationCommand {
  if (!Number.isFinite(command.x) || Math.abs(command.x) > 2) {
    throw new RangeError("x 必须在 [-2, 2] 米内");
  }
  if (!Number.isFinite(command.y) || Math.abs(command.y) > 2) {
    throw new RangeError("y 必须在 [-2, 2] 米内");
  }
  if (!Number.isFinite(command.turn) || Math.abs(command.turn) > 180) {
    throw new RangeError("turn 必须在 [-180, 180] 度内");
  }
  return Object.freeze({ ...command });
}

function inspectTurn(messages: readonly MessageLike[]): TurnState {
  let start = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    // DSH may append a plugin-authored runtime-context snapshot immediately
    // after the human/invocation message. It has role=user for prompt ordering,
    // but it must never become the semantic turn anchor.
    if (message.role === "user"
      && message.source?.kind !== "tool"
      && message.source?.form !== "snapshot") {
      start = index;
      break;
    }
  }
  const turn = start < 0 ? messages : messages.slice(start);
  const first = turn[0];
  const texts = (first?.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string);
  const invocation = texts.map(parseInvocation).find((value) => value !== undefined);
  const namesByCall = new Map<string, string>();
  const calls: string[] = [];
  const results: Array<{ name: string; isError: boolean; value?: unknown }> = [];
  for (const message of turn) {
    for (const block of message.content ?? []) {
      if (block.type === "tool-call" && typeof block.name === "string") {
        calls.push(block.name);
        if (typeof block.id === "string") namesByCall.set(block.id, block.name);
      }
      if (block.type === "tool-result" && typeof block.toolCallId === "string") {
        const name = namesByCall.get(block.toolCallId) ?? "unknown";
        results.push({
          name,
          isError: block.isError === true,
          ...(parseResultValue(block.content) === undefined
            ? {}
            : { value: parseResultValue(block.content) }),
        });
      }
    }
  }
  return Object.freeze({
    text: texts.filter((text) => parseInvocation(text) === undefined).join("\n"),
    ...(invocation === undefined ? {} : { invocation }),
    calls: Object.freeze(calls),
    results: Object.freeze(results),
  });
}

function parseInvocation(text: string): InvocationEnvelope | undefined {
  try {
    const parsed = JSON.parse(text) as {
      protocol?: unknown;
      invocation?: { runId?: unknown; args?: unknown };
    };
    if (parsed.protocol !== "clawspine.invocation.v1"
      || typeof parsed.invocation?.runId !== "string") return undefined;
    const args = parsed.invocation.args;
    return {
      runId: parsed.invocation.runId,
      args: args !== null && typeof args === "object" && !Array.isArray(args)
        ? args as Record<string, unknown>
        : {},
    };
  } catch {
    return undefined;
  }
}

function parseResultValue(content: readonly BlockLike[] | undefined): unknown {
  const text = content?.find((block) => block.type === "text" && typeof block.text === "string")?.text;
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch { return text; }
}

function requireInvocation(turn: TurnState): InvocationEnvelope {
  if (turn.invocation === undefined) throw new TypeError("missing clawspine.invocation.v1 envelope");
  return turn.invocation;
}

function commandFromInvocation(invocation: InvocationEnvelope): NavigationCommand {
  return validateNavigationCommand({
    x: numberField(invocation.args.x, "x"),
    y: numberField(invocation.args.y, "y"),
    turn: numberField(invocation.args.turn, "turn"),
  });
}

function numberField(value: unknown, name: string): number {
  if (typeof value !== "number") throw new TypeError(`invocation ${name} must be a number`);
  return value;
}

function finalPose(turn: TurnState) {
  const latest = [...turn.results].reverse().find(({ name, value }) =>
    name === "read_pose" && value !== null && typeof value === "object")?.value as
    | Record<string, unknown>
    | undefined;
  return {
    frame: typeof latest?.frame === "string" ? latest.frame : "world",
    x: typeof latest?.x === "number" ? latest.x : 0,
    y: typeof latest?.y === "number" ? latest.y : 0,
    yaw: typeof latest?.yaw_rad === "number" ? latest.yaw_rad : 0,
  };
}

function toolCallChunks(name: string, args: unknown): readonly StreamChunk[] {
  // DSH Sessions are durable across process and Cordis plugin restarts. A
  // per-adapter counter restarts at zero and can therefore reuse a callId in
  // an existing Session, which makes Conversation/Trajectory assembly
  // ambiguous. UUIDs keep the otherwise deterministic script replay-safe.
  const id = CallId(`validation-call-${randomUUID()}`);
  const raw = JSON.stringify(args);
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id, name, argumentsDelta: raw },
    { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: raw } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

function textChunks(text: string): readonly StreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
