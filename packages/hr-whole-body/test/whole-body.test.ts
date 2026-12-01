import { expect, it } from "vitest";
import { wholeBodyAgent, wholeBodyReport } from "../src/index.js";

it("is a native typed HR with an independent YAML role, not a VLA or coding loop", () => {
  expect(wholeBodyAgent.id).toBe("hr-whole-body");
  expect(wholeBodyAgent.modelRole).toBe("whole-body");
  expect(wholeBodyAgent.requiredModalities).toEqual(["text", "image"]);
  expect(wholeBodyAgent.dispatchAllowlist).toEqual(["whole_body_goal"]);
  expect(wholeBodyAgent.toolAllowlist).toContain("execute_whole_body");
  expect(wholeBodyAgent.toolAllowlist).not.toContain("execute_manipulation");
  expect(wholeBodyAgent.toolAllowlist).not.toContain("execute_navigation");
  expect(wholeBodyAgent.webAdvisoryToolAllowlist).not.toContain("execute_whole_body");
  expect(wholeBodyAgent.toolAllowlist).toContain("read_whole_body_state");
  expect(wholeBodyAgent.toolAllowlist).toContain("read_third_person");
});
it("terminal assessment preserves actual evidence without pretending to be the benchmark judge", () => {
  const result = { runId: "test-parent", status: "blocked", summary: "Stopped; gesture outcome unknown", evidenceRefs: ["test-receipt"] };
  expect(wholeBodyReport.correlate(result)).toBe("test-parent");
  expect(wholeBodyReport.parse(result)).toEqual(result);
  expect(wholeBodyReport.parameters.properties).not.toHaveProperty("taskSuccess");
});
