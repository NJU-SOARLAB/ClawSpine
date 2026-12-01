import { expect, it } from "vitest";
import { navigationAgent, navigationAgentForConfig, navigationExecutionReport } from "../src/index.js";
it("keeps legacy Navigation and provides one scene-neutral Navigation HR", () => {
  expect(navigationAgentForConfig()).toBe(navigationAgent);
  const unified = navigationAgentForConfig({ unifiedSkills: true });
  expect(unified.id).toBe("hr-navigation"); expect(unified.toolAllowlist).toContain("execute_navigation");
  expect(unified.toolAllowlist).not.toContain("execute_manipulation"); expect(unified.toolAllowlist).not.toContain("walk");
  expect(navigationExecutionReport.toolName).toBe("navigation_report");
});
