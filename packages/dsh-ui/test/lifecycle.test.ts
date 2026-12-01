import {
  TERMINAL_RESULT_PRESENTATION_KIND,
} from "@clawspine/dsh-runtime/terminal-presentation";
import { describe, expect, it } from "vitest";
import type {
  ConversationMatch,
  ConversationNodeContext,
  SessionEvent,
} from "@clawspine/dsh-runtime/compat/ui-client";
import { CLAWSPINE_LIFECYCLE_DEFINITIONS } from "../src/client/lifecycle.js";
import type { ClawSpineLifecycleData } from "../src/types.js";

function event(value: unknown): SessionEvent {
  return value as SessionEvent;
}

function match<Role extends "start" | "update">(value: SessionEvent, role: Role) {
  return { event: value, role, location: { kind: "unresolved" as const } };
}

describe("ClawSpine lifecycle Conversation definitions", () => {
  it("registers distinct replay definitions for Safety, Navigation, and Mission", () => {
    expect(CLAWSPINE_LIFECYCLE_DEFINITIONS.map((item) => item.kind)).toEqual([
      "clawspine.safety-lifecycle",
      "clawspine.navigation-lifecycle",
      "clawspine.maintenance-lifecycle",
      "clawspine.vision-lifecycle",
      "clawspine.mission-lifecycle",
      "clawspine.manipulation-lifecycle",
    ]);
  });

  it("replays a manipulation completion only through the native validated terminal result", () => {
    const definition = CLAWSPINE_LIFECYCLE_DEFINITIONS.find((item) => item.kind === "clawspine.manipulation-lifecycle")!;
    const startEvent = event({ type: "tool/call", seq: 40, time: 400, data: {
      callId: "manip-call", name: "manipulation_complete",
      arguments: JSON.stringify({ runId: "hr-run", status: "completed" }),
    } });
    const started = definition.start({} as never, match(startEvent, "start"), {} as never);
    expect(started).toMatchObject({ domain: "manipulation", phase: "running", correlationId: "hr-run" });
    // Model prose or a bare tool success is not host-verified physical evidence.
    expect(definition.match(event({ type: "tool/result", data: { message: { source: { callId: "manip-call" } } } }))).toBeNull();
    const terminal = event({ type: "tool/result", seq: 41, time: 450, data: {
      message: { source: { kind: "tool", callId: "manip-call" } },
      meta: { kind: TERMINAL_RESULT_PRESENTATION_KIND, terminalResult: "manipulation-complete",
        toolName: "manipulation_complete", correlationId: "hr-run",
        parameters: { runId: "hr-run", status: "failed", reason: "measured release incomplete" } },
    } });
    expect(definition.match(terminal)).toEqual({ id: "manip-call", role: "update" });
    expect(definition.update({ state: started } as never, match(terminal, "update")))
      .toMatchObject({ phase: "failed", outcome: "failed", reason: "measured release incomplete" });
  });

  it("replays direct terminal call/result events using durable presentation metadata", () => {
    const definition = CLAWSPINE_LIFECYCLE_DEFINITIONS[0]!;
    const startEvent = event({
      type: "tool/call",
      seq: 10,
      time: 100,
      data: {
        turn: 1,
        step: 1,
        callId: "call-1",
        name: "safety_verdict",
        arguments: JSON.stringify({ auditId: "audit-1", verdict: "allow", reason: "fresh", risk: "low" }),
      },
    });
    const resultEvent = event({
      type: "tool/result",
      seq: 11,
      time: 120,
      data: {
        turn: 1,
        step: 1,
        message: { source: { kind: "tool", callId: "call-1" } },
        meta: {
          kind: TERMINAL_RESULT_PRESENTATION_KIND,
          terminalResult: "safety-verdict",
          toolName: "safety_verdict",
          correlationId: "audit-1",
          parameters: { auditId: "audit-1", verdict: "allow", reason: "fresh", risk: "low" },
        },
      },
    });
    expect(definition.match(startEvent)).toEqual({ id: "call-1", role: "start" });
    expect(definition.match(resultEvent)).toEqual({ id: "call-1", role: "update" });
    const started = definition.start({} as ConversationNodeContext<ClawSpineLifecycleData>, match(startEvent, "start"), {} as never);
    expect(started).toMatchObject({ phase: "running", correlationId: "audit-1" });
    const completed = definition.update(
      { state: started } as ConversationNodeContext<ClawSpineLifecycleData> & { state: ClawSpineLifecycleData },
      match(resultEvent, "update"),
    );
    expect(completed).toMatchObject({ phase: "succeeded", completedAtMs: 120 });
  });

  it("renders valid block/emergency and domain failures as failed outcomes", () => {
    const definition = CLAWSPINE_LIFECYCLE_DEFINITIONS[0]!;
    const startEvent = event({
      type: "tool/call",
      seq: 30,
      time: 300,
      data: {
        callId: "call-block",
        name: "safety_verdict",
        arguments: JSON.stringify({ auditId: "audit-block", verdict: "block", reason: "person ahead", risk: "high" }),
      },
    });
    const resultEvent = event({
      type: "tool/result",
      seq: 31,
      time: 325,
      data: {
        message: { source: { kind: "tool", callId: "call-block" } },
        meta: {
          kind: TERMINAL_RESULT_PRESENTATION_KIND,
          terminalResult: "safety-verdict",
          toolName: "safety_verdict",
          correlationId: "audit-block",
          parameters: { auditId: "audit-block", verdict: "block", reason: "person ahead", risk: "high" },
        },
      },
    });
    const started = definition.start({} as never, match(startEvent, "start"), {} as never);
    expect(definition.update(
      { state: started } as never,
      match(resultEvent, "update"),
    )).toMatchObject({ phase: "failed", outcome: "block", reason: "person ahead" });
  });

  it("leaves nested Code Mode finality to native Trajectory and never claims unrelated results", () => {
    const definition = CLAWSPINE_LIFECYCLE_DEFINITIONS[1]!;
    const nestedStart = event({
      type: "tool/ptc-dispatch-start",
      seq: 20,
      time: 200,
      data: {
        rootCallId: "root",
        parentCallId: "parent",
        subCallId: "sub",
        name: "navigation_complete",
        arguments: { runId: "nav-1", status: "failed", reason: "blocked" },
      },
    });
    const nestedResult = event({
      type: "tool/ptc-dispatch",
      seq: 21,
      time: 230,
      data: {
        rootCallId: "root",
        parentCallId: "parent",
        subCallId: "sub",
        name: "navigation_complete",
        arguments: { runId: "nav-1", status: "failed", reason: "blocked" },
        isError: true,
        content: [{ type: "text", text: "blocked by safety" }],
      },
    });
    expect(definition.match(nestedStart)).toBeNull();
    expect(definition.match(nestedResult)).toBeNull();
    expect(definition.match(event({
      type: "tool/result",
      seq: 22,
      time: 240,
      data: { message: { source: { kind: "tool", callId: "other" } } },
    }))).toBeNull();
  });
});
