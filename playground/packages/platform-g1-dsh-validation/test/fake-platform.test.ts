import type { Invocation, ToolExecutionContext } from "@clawspine/core";
import { describe, expect, it } from "vitest";
import { createValidationPlatformFactory, ValidationRosPort } from "../src/fake-platform.js";
import { resolveConfig } from "../src/config.js";

describe("explicit smoke platform", () => {
  it("is opt-in while acceptance defaults to production rclnodejs", () => {
    expect(resolveConfig({}).useFakePlatform).toBe(false);
    expect(resolveConfig({ useFakePlatform: true }).useFakePlatform).toBe(true);
  });

  it("feeds every health topic and advances odometry through real low-reflex handlers", async () => {
    let ros: ValidationRosPort | undefined;
    const factory = createValidationPlatformFactory({ onCreate: (_platform, value) => { ros = value; } });
    const platform = factory.create({
      mode: "watchdog",
      nodeName: "validation",
      watchdogSocketPath: "/unused-in-explicit-smoke",
    });
    await platform.start();
    expect(ros).toBeDefined();
    expect(platform.topicHealthSnapshot().healthy).toBe(true);

    const turn = platform.tools.find(({ descriptor }) => descriptor.name === "turn_to");
    const walk = platform.tools.find(({ descriptor }) => descriptor.name === "walk_to");
    expect(turn).toBeDefined();
    expect(walk).toBeDefined();
    const turnResult = await turn!.execute({ angle: 15, mode: "relative", speed: 0.8 }, context("turn_to"));
    const walkResult = await walk!.execute({ x: 0.25, y: 0, speed: 0.8 }, context("walk_to"));
    expect(turnResult).toMatchObject({ reached: true });
    expect(walkResult).toMatchObject({ reached: true });
    expect(platform.sensors.pose()).toMatchObject({ frame: "world" });
    expect(Math.hypot(ros!.pose.x, ros!.pose.y)).toBeGreaterThan(0.09);
    expect(Math.abs(ros!.pose.yaw)).toBeGreaterThan(0.1);
    await platform.close();
  });
});

function context(toolName: string): ToolExecutionContext {
  const invocation: Invocation = {
    commandId: `command-${toolName}`,
    runId: `run-${toolName}`,
    robotId: "g1-unit-01",
    principal: { id: "smoke", kind: "service", roles: ["validation"] },
    toolName,
    args: {},
    deadlineMs: Date.now() + 5_000,
    sourceAgentId: "validation",
    sourceSessionId: "validation",
    priorityTier: "high-reflex",
  };
  return {
    invocation,
    signal: new AbortController().signal,
    emit: () => ({ status: "enqueued" }),
  };
}
