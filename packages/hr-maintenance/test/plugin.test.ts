import { describe, expect, it } from "vitest";
import { hrResultContract, maintenanceAgent } from "../src/index.js";

describe("hr-maintenance", () => {
  it("uses the exact hr_result ABI and only health/maintenance tools", () => {
    expect(Object.keys(hrResultContract.parameters.properties ?? {}).sort()).toEqual([
      "reason", "result", "runId", "status",
    ]);
    expect(hrResultContract.correlationField).toBe("runId");
    expect(maintenanceAgent.modelRole).toBe("maintenance");
    expect(maintenanceAgent.priorityTier).toBe("high-reflex");
    expect(maintenanceAgent.toolAllowlist).toEqual([
      "read_health_metrics",
      "run_diagnostics",
      "schedule_maintenance",
      "idle_robot",
    ]);
    expect(maintenanceAgent.webAdvisoryToolAllowlist).toEqual(["read_health_metrics"]);
    expect(maintenanceAgent.toolAllowlist).not.toContain("walk");
  });

  it("projects schema-validated parameters without changing correlation", () => {
    const value = {
      runId: "run-1",
      status: "degraded" as const,
      result: { batteryHealth: 0.7 },
      reason: "capacity below maintenance threshold",
    };
    expect(hrResultContract.correlate(value)).toBe("run-1");
    expect(hrResultContract.parse(value)).toEqual(value);
  });
});
