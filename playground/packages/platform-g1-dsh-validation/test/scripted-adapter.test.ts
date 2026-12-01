import { CallId, type GenerateOptions, type StreamChunk } from "@clawspine/dsh-runtime/compat/agent-loop";
import { describe, expect, it } from "vitest";
import {
  MISSION_OPERATOR_TOOL,
  OPERATOR_TOOL,
  parseMissionObjective,
  parseNavigationCommand,
  VALIDATION_MODEL,
  VALIDATION_PROVIDER,
  ValidationScriptedAdapter,
} from "../src/scripted-adapter.js";

describe("ValidationScriptedAdapter", () => {
  it("advertises the exact offline text+image route", async () => {
    const adapter = new ValidationScriptedAdapter();
    await expect(adapter.resolveModel(VALIDATION_PROVIDER, VALIDATION_MODEL)).resolves.toMatchObject({
      provider: VALIDATION_PROVIDER,
      id: VALIDATION_MODEL,
      inputModalities: ["text", "image"],
    });
    await expect(adapter.resolveModel("other", VALIDATION_MODEL)).rejects.toThrow("unknown validation model");
  });

  it("returns a neutral title for rc.6 auxiliary no-tool requests", async () => {
    const chunks = await collect(new ValidationScriptedAdapter(), {
      tools: [],
      messages: [user("为这个持久 Session 生成标题")],
    });
    expect(toolCalls(chunks)).toEqual([]);
    expect(textOutput(chunks)).toBe("ClawSpine Agent 会话");
  });

  it("parses the documented Chinese command and rejects unbounded input", () => {
    expect(parseNavigationCommand("导航验证 x=0.25 y=-0.1 turn=15")).toEqual({
      x: 0.25,
      y: -0.1,
      turn: 15,
    });
    expect(() => parseNavigationCommand("go x=1 y=0 turn=0")).toThrow("导航验证");
    expect(() => parseNavigationCommand("导航验证 x=3 y=0 turn=0")).toThrow("[-2, 2]");
  });

  it("turns an operator Web followup into the validation tool", async () => {
    const adapter = new ValidationScriptedAdapter();
    const chunks = await collect(adapter, {
      tools: [OPERATOR_TOOL],
      messages: [user("导航验证 x=0.4 y=0.1 turn=-20")],
    });
    expect(toolCall(chunks)).toEqual({
      name: OPERATOR_TOOL,
      arguments: { x: 0.4, y: 0.1, turn: -20 },
    });
  });

  it("keeps tool call IDs unique across adapter restarts for durable Sessions", async () => {
    const first = await collect(new ValidationScriptedAdapter(), {
      tools: [OPERATOR_TOOL],
      messages: [user("导航验证 x=0.4 y=0.1 turn=-20")],
    });
    const second = await collect(new ValidationScriptedAdapter(), {
      tools: [OPERATOR_TOOL],
      messages: [user("导航验证 x=0.4 y=0.1 turn=-20")],
    });

    expect(toolCallId(first)).toMatch(/^validation-call-[0-9a-f-]{36}$/u);
    expect(toolCallId(second)).not.toBe(toolCallId(first));
  });

  it("anchors the operator turn before a trailing rc.6 runtime-context snapshot", async () => {
    const adapter = new ValidationScriptedAdapter();
    const chunks = await collect(adapter, {
      tools: [OPERATOR_TOOL],
      messages: [
        user("导航验证 x=0.4 y=0.1 turn=-20"),
        snapshot("runtime state: Safety ACTIVE, telemetry synchronized"),
      ],
    });
    expect(toolCall(chunks)).toEqual({
      name: OPERATOR_TOOL,
      arguments: { x: 0.4, y: 0.1, turn: -20 },
    });
  });

  it("submits only explicit Chinese Mission commands and keeps questions text-only", async () => {
    expect(parseMissionObjective("执行任务：导航到 x=0.1 y=0 turn=5"))
      .toBe("导航到 x=0.1 y=0 turn=5");
    expect(parseMissionObjective("导航到 x=0.1 y=0 turn=5"))
      .toBe("导航到 x=0.1 y=0 turn=5");
    expect(parseMissionObjective("你会如何执行这个任务？")).toBeUndefined();

    const adapter = new ValidationScriptedAdapter();
    const command = await collect(adapter, {
      tools: [MISSION_OPERATOR_TOOL],
      messages: [user("执行任务：导航到 x=0.1 y=0 turn=5")],
    });
    expect(toolCall(command)).toEqual({
      name: MISSION_OPERATOR_TOOL,
      arguments: { objective: "导航到 x=0.1 y=0 turn=5" },
    });

    const question = await collect(adapter, {
      tools: [MISSION_OPERATOR_TOOL],
      messages: [user("当前 Mission Agent 状态如何？")],
    });
    expect(toolCalls(question)).toEqual([]);
    expect(textOutput(question)).toContain("咨询模式");
    expect(textOutput(question)).toContain("submit_mission");
  });

  it("reports the submit_mission structured result without inventing success", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [user("执行任务：导航到 x=0.1 y=0 turn=5")];
    const first = await collect(adapter, { tools: [MISSION_OPERATOR_TOOL], messages });
    appendToolResult(messages, first, {
      commandId: "mission-submit:call-1",
      missionRunId: "mission-1",
      status: "succeeded",
      outcome: { missionRunId: "mission-1", state: "completed", summary: "done" },
      mission: { missionRunId: "mission-1", state: "completed", revision: 2 },
      replayed: false,
    });
    const report = await collect(adapter, { tools: [MISSION_OPERATOR_TOOL], messages });
    expect(toolCalls(report)).toEqual([]);
    expect(textOutput(report)).toContain("结构化工具结果");
    expect(textOutput(report)).toContain('"missionRunId": "mission-1"');
    expect(textOutput(report)).toContain('"status": "succeeded"');
  });

  it("finishes a blocked offline submission with prose and starts only a later explicit fresh request", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [user("执行任务：导航到 x=0.1 y=0 turn=5")];
    const first = await collect(adapter, { tools: [MISSION_OPERATOR_TOOL], messages });
    appendToolResult(messages, first, {
      commandId: "offline-command", missionRunId: "offline-blocked-mission", status: "succeeded",
      outcome: { missionRunId: "offline-blocked-mission", state: "blocked", summary: "offline safety block" },
      mission: { missionRunId: "offline-blocked-mission", state: "blocked" }, replayed: false,
    });
    const report = await collect(adapter, { tools: [MISSION_OPERATOR_TOOL], messages });
    expect(toolCalls(report)).toEqual([]);
    expect(textOutput(report)).toContain('"state": "blocked"');
    expect(textOutput(report)).toContain("offline-blocked-mission");
    expect(textOutput(report)).not.toContain('"state": "completed"');
    messages.push({ role: "assistant", source: { kind: "model" }, content: [{ type: "text", text: textOutput(report) }] });
    messages.push(user("执行任务：检查电池健康"));
    const next = await collect(adapter, { tools: [MISSION_OPERATOR_TOOL], messages });
    expect(toolCall(next)).toEqual({ name: MISSION_OPERATOR_TOOL, arguments: { objective: "检查电池健康" } });
  });

  it("drives Mission through durable state, Safeguard and Navigation with exact correlation", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [invocation("mission-1", {
      objective: "导航到 x=0.1 y=0 turn=5",
    })];
    const tools = [
      "read_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_navigation",
      "mission_commit",
    ];

    const read = await collect(adapter, { tools, messages });
    expect(toolCall(read)).toEqual({
      name: "read_mission_state",
      arguments: { missionRunId: "mission-1" },
    });
    appendToolResult(messages, read, {
      mission: { missionRunId: "mission-1", state: "running", revision: 1 },
    });

    const safeguard = await collect(adapter, { tools, messages });
    expect(toolCall(safeguard)).toEqual({
      name: "invoke_hr_safeguard",
      arguments: {
        missionRunId: "mission-1",
        parentRunId: "mission-1",
        objective: "导航到 x=0.1 y=0 turn=5",
      },
    });
    appendToolResult(messages, safeguard, {
      auditId: "proxy-call:hr-safeguard",
      verdict: "allow",
      reason: "safe",
      risk: "low",
    });

    const navigation = await collect(adapter, { tools, messages });
    expect(toolCall(navigation)).toEqual({
      name: "invoke_hr_navigation",
      arguments: {
        missionRunId: "mission-1",
        parentRunId: "mission-1",
        objective: "导航到 x=0.1 y=0 turn=5",
        x: 0.1,
        y: 0,
        turn: 5,
      },
    });
    appendToolResult(messages, navigation, {
      runId: "proxy-call:hr-navigation",
      status: "arrived",
      finalPose: { frame: "world", x: 0.1, y: 0, yaw: 0.087 },
      reason: "goal reached",
    });

    const terminal = await collect(adapter, { tools, messages });
    expect(toolCall(terminal)).toEqual({
      name: "mission_commit",
      arguments: {
        missionRunId: "mission-1",
        state: "completed",
        summary: "Navigation HR arrived: goal reached",
      },
    });
  });

  it("fails Mission closed when durable state or navigation parameters are invalid", async () => {
    const adapter = new ValidationScriptedAdapter();
    const tools = [
      "read_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_navigation",
      "mission_commit",
    ];
    const mismatched = [invocation("mission-state-mismatch", { objective: "巡检机房" })];
    const read = await collect(adapter, { tools, messages: mismatched });
    appendToolResult(mismatched, read, {
      canonical: { mission: { missionRunId: "other-run", state: "running" } },
    });
    expect(toolCall(await collect(adapter, { tools, messages: mismatched }))).toEqual({
      name: "mission_commit",
      arguments: {
        missionRunId: "mission-state-mismatch",
        state: "failed",
        summary: "durable mission state is missing or mismatched",
      },
    });

    const missingCoordinates = [invocation("mission-missing-coordinates", { objective: "导航到会议室" })];
    const durable = await collect(adapter, { tools, messages: missingCoordinates });
    appendToolResult(missingCoordinates, durable, {
      mission: { missionRunId: "mission-missing-coordinates", state: "running" },
    });
    const audit = await collect(adapter, { tools, messages: missingCoordinates });
    appendToolResult(missingCoordinates, audit, {
      verdict: "allow",
      reason: "safe",
      risk: "low",
    });
    expect(toolCall(await collect(adapter, { tools, messages: missingCoordinates }))).toEqual({
      name: "mission_commit",
      arguments: {
        missionRunId: "mission-missing-coordinates",
        state: "failed",
        summary: "navigation objective requires explicit bounded x, y, and turn values",
      },
    });
  });

  it("maps Safeguard and Navigation proxy failures to blocked and failed Mission terminals", async () => {
    const adapter = new ValidationScriptedAdapter();
    const tools = [
      "read_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_navigation",
      "mission_commit",
    ];
    const blocked = [invocation("mission-safety-error", {
      objective: "导航到 x=0.1 y=0 turn=5",
    })];
    const blockedRead = await collect(adapter, { tools, messages: blocked });
    appendToolResult(blocked, blockedRead, {
      mission: { missionRunId: "mission-safety-error", state: "running" },
    });
    const blockedAudit = await collect(adapter, { tools, messages: blocked });
    appendToolResult(blocked, blockedAudit, { error: "provider unavailable" }, true);
    expect(toolCall(await collect(adapter, { tools, messages: blocked }))).toMatchObject({
      name: "mission_commit",
      arguments: { missionRunId: "mission-safety-error", state: "blocked" },
    });

    const failed = [invocation("mission-navigation-error", {
      objective: "导航到 x=0.1 y=0 turn=5",
    })];
    const failedRead = await collect(adapter, { tools, messages: failed });
    appendToolResult(failed, failedRead, {
      mission: { missionRunId: "mission-navigation-error", state: "running" },
    });
    const failedAudit = await collect(adapter, { tools, messages: failed });
    appendToolResult(failed, failedAudit, { verdict: "allow", reason: "safe", risk: "low" });
    const failedNavigation = await collect(adapter, { tools, messages: failed });
    appendToolResult(failed, failedNavigation, { error: "navigation timed out" }, true);
    expect(toolCall(await collect(adapter, { tools, messages: failed }))).toMatchObject({
      name: "mission_commit",
      arguments: { missionRunId: "mission-navigation-error", state: "failed" },
    });
  });

  it("emits a one-step terminal verdict from host-provided safety evidence", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [invocation("audit-1", {
      sensorEvidence: { topicHealth: { healthy: true } },
    })];
    const result = await collect(adapter, { tools: ["safety_verdict"], messages });
    expect(toolCall(result)).toEqual({
      name: "safety_verdict",
      arguments: {
        auditId: "audit-1",
        verdict: "allow",
        reason: "offline validation host evidence is healthy",
        risk: "low",
      },
    });
  });

  it("answers idle HR interjections without fabricating an invocation or tool call", async () => {
    const adapter = new ValidationScriptedAdapter();
    const navigation = await collect(adapter, {
      tools: ["read_camera", "walk", "navigation_complete"],
      messages: [user("你现在会如何规划？")],
    });
    expect(toolCalls(navigation)).toEqual([]);
    expect(textOutput(navigation)).toContain("咨询模式");
    expect(textOutput(navigation)).toContain("不会调用 walk");

    const safeguard = await collect(adapter, {
      tools: ["safety_verdict"],
      messages: [user("目前有哪些安全风险？")],
    });
    expect(toolCalls(safeguard)).toEqual([]);
    expect(textOutput(safeguard)).toContain("咨询模式");
    expect(textOutput(safeguard)).toContain("不会提交 verdict");
  });

  it("drives camera, depth, pose, walk, turn, terminal perception and terminal schema", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [invocation("nav-1", { x: 0.25, y: 0, turn: 15 })];
    const expected = [
      "read_camera",
      "read_depth",
      "read_pose",
      "walk",
      "turn",
      "read_pose",
      "read_camera",
      "read_depth",
    ];
    for (const name of expected) {
      const chunks = await collect(adapter, {
        tools: [...expected, "navigation_complete"],
        messages,
      });
      const value = name === "read_pose"
        ? { frame: "world", x: 0.22, y: 0.04, yaw_rad: 0.25 }
        : name === "walk" || name === "turn" ? { reached: true } : { ok: true };
      expect(appendToolResult(messages, chunks, value).name).toBe(name);
    }
    const terminal = await collect(adapter, {
      tools: [...expected, "navigation_complete"],
      messages,
    });
    expect(toolCall(terminal)).toEqual({
      name: "navigation_complete",
      arguments: {
        runId: "nav-1",
        status: "arrived",
        finalPose: { frame: "world", x: 0.22, y: 0.04, yaw: 0.25 },
        reason: "offline scripted body-relative walk, relative turn, and terminal perception refresh completed",
      },
    });
  });

  it("reports blocked when a physical motion result did not reach its target", async () => {
    const adapter = new ValidationScriptedAdapter();
    const messages = [invocation("nav-not-reached", { x: 0.25, y: 0, turn: 0 })];
    for (const [name, value] of [
      ["read_camera", { ok: true }],
      ["read_depth", { ok: true }],
      ["read_pose", { frame: "world", x: 0, y: 0, yaw_rad: 0 }],
      ["walk", { reached: false, distance_error_m: 0.25 }],
    ] as const) {
      const chunks = await collect(adapter, {
        tools: ["read_camera", "read_depth", "read_pose", "walk", "navigation_complete"],
        messages,
      });
      expect(appendToolResult(messages, chunks, value).name).toBe(name);
    }
    const terminal = await collect(adapter, {
      tools: ["read_camera", "read_depth", "read_pose", "walk", "navigation_complete"],
      messages,
    });
    expect(toolCall(terminal)).toMatchObject({
      name: "navigation_complete",
      arguments: {
        runId: "nav-not-reached",
        status: "blocked",
        reason: "validation motion walk did not reach its target",
      },
    });
  });
});

type MessageFixture = {
  role: "user" | "assistant";
  source: { kind: string; form?: string };
  content: Array<Record<string, unknown>>;
};

function user(text: string): MessageFixture {
  return { role: "user", source: { kind: "user" }, content: [{ type: "text", text }] };
}

function snapshot(text: string): MessageFixture {
  return {
    role: "user",
    source: { kind: "plugin", form: "snapshot" },
    content: [{ type: "text", text }],
  };
}

function invocation(runId: string, args: Record<string, unknown>): MessageFixture {
  return user(JSON.stringify({
    protocol: "clawspine.invocation.v1",
    invocation: { runId, args },
  }));
}

async function collect(
  adapter: ValidationScriptedAdapter,
  input: { tools: readonly string[]; messages: readonly MessageFixture[] },
): Promise<StreamChunk[]> {
  const output: StreamChunk[] = [];
  const options = {
    provider: VALIDATION_PROVIDER,
    model: VALIDATION_MODEL,
    messages: input.messages,
    tools: input.tools.map((name) => ({ name, description: name, parameters: {} })),
  } as unknown as GenerateOptions;
  for await (const chunk of adapter.stream(options)) output.push(chunk);
  return output;
}

function toolCall(chunks: readonly StreamChunk[]): { name: string; arguments: unknown } {
  const end = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
  if (end?.type !== "block-end" || end.block.type !== "tool-call") throw new Error("missing tool call");
  return { name: end.block.name, arguments: JSON.parse(end.block.arguments) };
}

function toolCallId(chunks: readonly StreamChunk[]): string {
  const end = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
  if (end?.type !== "block-end" || end.block.type !== "tool-call") throw new Error("missing tool call");
  return String(end.block.id);
}

function toolCalls(chunks: readonly StreamChunk[]): string[] {
  return chunks.flatMap((chunk) =>
    chunk.type === "block-end" && chunk.block.type === "tool-call" ? [chunk.block.name] : []);
}

function textOutput(chunks: readonly StreamChunk[]): string {
  return chunks.flatMap((chunk) =>
    chunk.type === "text-delta" ? [chunk.text] : [])
    .join("");
}

function appendToolResult(
  messages: MessageFixture[],
  chunks: readonly StreamChunk[],
  value: unknown,
  isError = false,
): { name: string } {
  const end = chunks.find((chunk) => chunk.type === "block-end" && chunk.block.type === "tool-call");
  if (end?.type !== "block-end" || end.block.type !== "tool-call") throw new Error("missing tool call");
  const id = CallId(String(end.block.id));
  messages.push({
    role: "assistant",
    source: { kind: "model" },
    content: [{ type: "tool-call", id, name: end.block.name, arguments: end.block.arguments }],
  });
  messages.push({
    role: "user",
    source: { kind: "tool" },
    content: [{
      type: "tool-result",
      toolCallId: id,
      content: [{ type: "text", text: JSON.stringify(value) }],
      isError,
    }],
  });
  return { name: end.block.name };
}
