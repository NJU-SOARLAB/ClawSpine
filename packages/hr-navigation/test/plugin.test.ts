import { describe, expect, it, vi } from "vitest";
import type { Context } from "@clawspine/dsh-runtime/compat";
import { ModelRoleRegistry } from "@clawspine/dsh-runtime";
import {
  navigationAgent,
  navigationCompleteContract,
  visionObserverAgent,
  visionObservationContract,
} from "../src/index.js";

function effectContext(): Context {
  return { effect(execute: () => unknown) { return execute(); } } as unknown as Context;
}

describe("hr-navigation", () => {
  it("keeps navigation and vision observation as separate typed sessions", () => {
    expect(navigationAgent.terminalResult).toBe("navigation-complete");
    expect(visionObserverAgent.displayName).toBe("Vision Observer");
    expect(visionObserverAgent.terminalResult).toBe("vision-observation");
    expect(navigationCompleteContract.toolName).toBe("navigation_complete");
    expect(visionObservationContract.toolName).toBe("vision_observation");
    expect(navigationAgent.toolAllowlist).toContain("walk");
    expect(navigationAgent.dispatchAllowlist).toEqual(["navigation_goal"]);
    expect(navigationAgent.toolAllowlist).toContain("read_pose");
    expect(navigationAgent.toolAllowlist).not.toContain("navigation_goal");
    expect(navigationAgent.dispatchAllowlist).not.toContain("read_pose");
    expect(visionObserverAgent.toolAllowlist).not.toContain("walk");
    expect(navigationAgent.webAdvisoryToolAllowlist).toEqual([
      "read_camera", "read_depth", "read_pose",
    ]);
    expect(visionObserverAgent.webAdvisoryToolAllowlist).toEqual([
      "read_camera", "read_depth", "read_pose",
    ]);
  });

  it("requires a real text+image VLM before either Agent can be created", async () => {
    expect(navigationAgent.requiredModalities).toEqual(["text", "image"]);
    expect(visionObserverAgent.requiredModalities).toEqual(["text", "image"]);
    const roles = new ModelRoleRegistry(effectContext());
    roles.register({ role: "vision", provider: "provider", model: "text-only" });
    const resolver = vi.fn(async () => ({
      provider: "provider",
      id: "text-only",
      name: "Text only",
      inputModalities: ["text"] as const,
    }));
    await expect(roles.resolve("vision", ["text", "image"], resolver)).rejects.toMatchObject({
      code: "MODEL_MODALITY_UNSUPPORTED",
    });
  });

  it("distinguishes whole-image depth from path clearance while retaining fail-closed perception rules", () => {
    let prompt = "";
    navigationAgent.setup?.({ systemPrompt: { section(value: { text: string }) {
      prompt = value.text;
      return () => undefined;
    } } } as never, { id: "navigation-prompt-fixture" } as never);
    expect(prompt).toContain("current camera, depth, and pose data before every walk or turn");
    expect(prompt).toContain("Whole-image minimum depth is axial camera depth, not clearance along the requested path");
    expect(prompt).toContain("may include floor or peripheral geometry");
    expect(prompt).toContain("alone proves neither free passage nor an obstruction on that path");
    expect(prompt).toContain("requested heading and the robot's swept footprint");
    expect(prompt).toContain("Do not invent calibration, segmentation, or clearance measurements");
    expect(prompt).toContain("If safe passage for that footprint cannot be established, report blocked");
    expect(prompt).toContain("Stop and report blocked when perception is stale, ambiguous, or unsafe");
    expect(prompt).toContain("Never call business, maintenance, or unrestricted actuator tools");
    expect(prompt).toContain("navigation_complete with the exact request runId");
  });

  it("rejects uncalibrated VLM confidence in the domain parser", () => {
    expect(() => visionObservationContract.parse({
      runId: "run-1",
      objects: [],
      freeSpace: [],
      hazards: [],
      confidence: 1.2,
    })).toThrow(/between 0 and 1/);
  });

  it("permits uncertain qualitative observations without fabricated directional or rear clearances", () => {
    let prompt = "";
    visionObserverAgent.setup?.({ systemPrompt: { section(value: { text: string }) {
      prompt = value.text;
      return () => undefined;
    } } } as never, { id: "vision-observer-prompt-fixture" } as never);
    expect(prompt).toContain("Do not invent metric clearance or coverage of unseen areas");
    expect(prompt).toContain("behind the robot when only forward-facing images are available");
    expect(prompt).toContain("Whole-image depth statistics are not directional free-space measurements");
    expect(prompt).toContain("return freeSpace as an empty array");
    expect(prompt).toContain("Qualitative descriptions of visible objects and hazards do not require metric calibration");
    expect(prompt).toContain("Navigation HR assesses motion using its own current readings");
    expect(visionObservationContract.parse({
      runId: "observation-1", objects: [], freeSpace: [],
      hazards: [{ kind: "uncertain-clearance", severity: "medium", description: "Visible furniture; metric and rear clearance unknown." }],
      confidence: 0.4,
    })).toMatchObject({ freeSpace: [], confidence: 0.4 });
  });

  it("keeps read-only host invocations typed and blocked without inventing arrival or advisory authority", () => {
    let prompt = "";
    navigationAgent.setup?.({ systemPrompt: { section(value: { text: string }) {
      prompt = value.text;
      return () => undefined;
    } } } as never, { id: "navigation-typed-prompt-fixture" } as never);
    expect(prompt).toContain("Every trusted host-dispatched clawspine.invocation.v1 envelope is a typed request");
    expect(prompt).toContain("including read-only requests and requests nested under args");
    expect(prompt).toContain("active outer invocation.runId");
    expect(prompt).toContain("never silently switch it to advisory conversation");
    expect(prompt).toContain("do not move: obtain the actual read_pose result");
    expect(prompt).toContain("navigation_complete with status blocked, that actual finalPose, and a no-motion reason");
    expect(prompt).toContain("Never invent an arrived result or a pose");
    expect(prompt).toContain("Only native Web conversation without an active host invocation is advisory");
    expect(navigationCompleteContract.parameters).toMatchObject({
      properties: { status: { enum: ["arrived", "blocked", "failed"] } },
    });
  });
});
