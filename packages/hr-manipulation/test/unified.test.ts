import { expect, it } from "vitest";
import { manipulationAgent, manipulationAgentForConfig, manipulationExecutionReport } from "../src/index.js";
it("keeps legacy mode and opts the SAME HR into generic multi-step skills without a goal catalog", () => {
  expect(manipulationAgentForConfig()).toBe(manipulationAgent);
  const unified = manipulationAgentForConfig({ unifiedSkills: true });
  expect(unified.id).toBe("hr-manipulation");
  expect(unified.toolAllowlist).toContain("execute_navigation");
  expect(unified.toolAllowlist).toContain("execute_manipulation");
  expect(unified.toolAllowlist).not.toContain("read_manipulation_state");
  expect(unified.terminalResult).toBe("manipulation-execution-report");
  expect(manipulationExecutionReport.parameters.properties).not.toHaveProperty("goal");
  expect(manipulationExecutionReport.parse({ runId: "test", status: "finished", summary: "Stopped, placement unknown", evidenceRefs: [] })).toMatchObject({ status: "finished" });
});
