import { expect, it } from "vitest";
import { missionAgent, missionAgentForConfig } from "../src/index.js";
it("opts into Whole Body HR without silently exposing the VLA fallback", () => {
  expect(missionAgentForConfig()).toBe(missionAgent);
  const spec = missionAgentForConfig({ unifiedSkills: true, enableWholeBody: true });
  expect(spec.toolAllowlist).toContain("invoke_hr_whole_body");
  expect(spec.toolAllowlist).not.toContain("invoke_hr_manipulation");
  expect(spec.toolAllowlist).not.toContain("execute_whole_body");
  expect(spec.toolAllowlist).toContain("invoke_hr_safeguard");
  expect(() => missionAgentForConfig({ enableWholeBody: true })).toThrow();
  expect(() => missionAgentForConfig({ unifiedSkills: true, enableWholeBody: true, enableManipulation: true })).toThrow();
});
