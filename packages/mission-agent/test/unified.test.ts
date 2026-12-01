import { expect, it } from "vitest";
import { missionAgent, missionAgentForConfig } from "../src/index.js";
it("unified Mission composes existing HRs and retains unchanged legacy defaults", () => {
  expect(missionAgentForConfig()).toBe(missionAgent);
  const unified = missionAgentForConfig({ enableManipulation: true, unifiedSkills: true });
  expect(unified.id).toBe("mission-agent");
  expect(unified.toolAllowlist).toEqual(expect.arrayContaining(["read_scene", "invoke_hr_navigation", "invoke_hr_manipulation"]));
  expect(unified.toolAllowlist).not.toContain("execute_manipulation"); expect(unified.toolAllowlist).not.toContain("read_manipulation_state");
  expect(() => missionAgentForConfig({ unifiedSkills: true })).toThrow();
  expect(() => missionAgentForConfig({ unifiedSkills: true, enableManipulation: true, manipulationOnly: true })).toThrow();
});
