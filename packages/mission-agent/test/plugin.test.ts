import { describe, expect, it } from "vitest";
import { missionAgent, missionAgentForConfig, missionCommitContract } from "../src/index.js";

describe("mission-agent", () => {
  it("commits the exact mission root ABI", () => {
    expect(missionCommitContract.correlationField).toBe("missionRunId");
    expect(Object.keys(missionCommitContract.parameters.properties ?? {}).sort()).toEqual([
      "missionRunId", "state", "summary",
    ]);
  });

  it("has only business and HR proxy tools, never bottom-layer actions", () => {
    expect(missionAgent.modelRole).toBe("reasoning");
    expect(missionAgent.toolAllowlist).toEqual([
      "read_mission_state",
      "update_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_maintenance",
      "invoke_hr_navigation",
      "invoke_vision_observer",
    ]);
    expect(missionAgent.webAdvisoryToolAllowlist).toEqual(["read_mission_state"]);
    for (const forbidden of ["walk", "turn", "emergency_stop", "read_camera", "read_depth"]) {
      expect(missionAgent.toolAllowlist).not.toContain(forbidden);
    }
  });

  it("delegates a complete approved navigation objective rather than a standalone pose preflight", () => {
    let prompt = "";
    missionAgent.setup?.({ systemPrompt: { section(value: { text: string }) {
      prompt = value.text;
      return () => undefined;
    } } } as never, { id: "mission-prompt-fixture" } as never);
    expect(prompt).toContain("Request a safeguard verdict before delegating an action that can change physical state");
    expect(prompt).toContain("delegate the complete bounded objective and motion sequence, limits, and failure policy through invoke_hr_navigation");
    expect(prompt).toContain("Navigation HR owns collecting its baseline pose and fresh camera, depth, and pose before each motion");
    expect(prompt).toContain("Do not use invoke_hr_navigation as a pose getter or split out a read-only preflight request");
    expect(prompt).toContain("Never expand the operator's authorized motion");
    expect(prompt).toContain("Treat denied, stale, failed, or timed-out HR results as a blocked mission, never as permission");
  });

  it("keeps manipulation absent by default and opts into scene discovery and its bounded proxy", () => {
    expect(missionAgentForConfig()).toBe(missionAgent);
    expect(missionAgentForConfig({ enableManipulation: false })).toBe(missionAgent);
    expect(missionAgent.toolAllowlist).not.toContain("invoke_hr_manipulation");
    const enabled = missionAgentForConfig({ enableManipulation: true });
    expect(enabled.id).toBe(missionAgent.id);
    expect(enabled.toolAllowlist).toEqual([...missionAgent.toolAllowlist, "read_manipulation_state", "invoke_hr_manipulation"]);
    expect(enabled.webAdvisoryToolAllowlist).toEqual(["read_mission_state", "read_manipulation_state"]);
    let prompt = "";
    enabled.setup?.({ systemPrompt: { section(value: { text: string }) {
      prompt += value.text;
      return () => undefined;
    } } } as never, { id: "mission-manipulation-fixture" } as never);
    expect(prompt).toContain("After an explicit Safeguard allow");
    expect(prompt).toContain("current measured scene");
    expect(prompt).toContain("real top-level JSON object");
    expect(prompt).toContain("never only mentioned in request/context prose");
    expect(prompt).toContain("one backend VLA episode holding chassis, arms, and hands together");
    expect(prompt).toContain("or claim real VLA success from model prose or test-mode evidence");
    expect(prompt).toContain("A missing, aborted, or failed receipt means execution or outcome is unknown");
    expect(prompt).toContain("not that the robot never moved or that no episode occurred");
    expect(prompt).toContain("trusted backend evidence explicitly proves no admission");
    expect(prompt).toContain("does not prove that the event never occurred");
    expect(prompt).toContain("Do not infer a failure cause or a pre-execution abort solely from false verification fields");
    expect(() => missionAgentForConfig({ enableManipulation: "true" as never })).toThrow(/boolean/u);
  });
  it("restricts unavailable Navigation/Vision only in an explicitly manipulation-only deployment", () => {
    const mixed = missionAgentForConfig({ enableManipulation: true });
    expect(mixed.toolAllowlist).toContain("invoke_vision_observer");
    expect(mixed.toolAllowlist).toContain("invoke_hr_navigation");
    const arena = missionAgentForConfig({ enableManipulation: true, manipulationOnly: true });
    expect(arena.toolAllowlist).not.toContain("invoke_vision_observer");
    expect(arena.toolAllowlist).not.toContain("invoke_hr_navigation");
    expect(arena.toolAllowlist).toContain("read_manipulation_state");
    expect(arena.toolAllowlist).toContain("invoke_hr_manipulation");
    let prompt = "";
    arena.setup?.({ systemPrompt: { section(value: { text: string }) { prompt += value.text; return () => undefined; } } } as never,
      { id: "arena-grounding-fixture" } as never);
    expect(prompt).toContain("description.sceneCatalog");
    expect(prompt).toContain("not an object substitution");
    expect(prompt).toContain("not a visual detector prediction");
    expect(prompt).toContain("Do not infer below-floor geometry from negative z alone");
    expect(prompt).toContain("Alias matching never overrides a real Safeguard block");
    expect(() => missionAgentForConfig({ manipulationOnly: true })).toThrow(/requires/);
    expect(() => missionAgentForConfig({ enableManipulation: true, manipulationOnly: "true" as never })).toThrow(/boolean/);
  });
});
