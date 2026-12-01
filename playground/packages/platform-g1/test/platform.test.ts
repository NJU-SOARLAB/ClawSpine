import { describe, expect, it } from "vitest";
import { ActuatorAuthority, DirectRosActuatorChannel } from "../src/actuator.js";
import { G1Platform } from "../src/platform.js";
import { G1_TOPICS, G1_SENSOR_TOPICS } from "../src/topics.js";
import { AdvancingClock, FakeActuator, FakeRosPort, toolContext } from "./helpers.js";

describe("G1Platform", () => {
  it("subscribes to the Python bridge topics with sensor QoS and exposes read-only tools", async () => {
    const ros = new FakeRosPort();
    const actuator = new FakeActuator();
    const platform = new G1Platform({ ros, actuator, clock: new AdvancingClock() });

    await platform.start();

    expect(platform.profile).toMatchObject({
      robotId: "g1-unit-01",
      identity: { id: "soar-1", name: "SOAR-1", model: "G1" },
    });
    expect(ros.subscriptions.map(({ topic }) => ({
      name: topic.name,
      type: topic.type,
      qos: topic.qos,
    }))).toEqual(G1_SENSOR_TOPICS.map((topic) => ({
      name: topic.name,
      type: topic.type,
      qos: {
        reliability: "best_effort",
        durability: "volatile",
        history: "keep_last",
        depth: 10,
      },
    })));
    expect(actuator.startCount).toBe(1);

    ros.emit(G1_TOPICS.battery, {
      percentage: 0.76,
      voltage: 48,
      current: -2,
      present: true,
    });
    const battery = platform.tools.find((tool) => tool.descriptor.name === "get_battery")!;
    expect(battery.descriptor.classification).toBe("read");
    expect(battery.descriptor.exclusiveResources).toEqual([]);
    expect(await battery.execute({}, toolContext("get_battery").context)).toMatchObject({
      percentage: 76,
      voltage: 48,
    });
    expect(platform.lowReflexes.every(({ priorityTier }) => priorityTier === "low-reflex")).toBe(true);

    await platform.close();
    expect(ros.subscriptions.every(({ closed }) => closed)).toBe(true);
    expect(actuator.closeCount).toBe(1);
  });

  it("never starts or calls an actuator in shadow mode", async () => {
    const ros = new FakeRosPort();
    const actuator = new FakeActuator();
    const platform = new G1Platform({
      ros,
      actuator,
      shadow: true,
      clock: new AdvancingClock(),
    });

    await platform.start();
    const walk = platform.tools.find((tool) => tool.descriptor.name === "walk_to")!;
    const output = await walk.execute({ x: 1, y: 0 }, toolContext("walk_to").context);

    expect(output).toMatchObject({ shadow: true, published: false });
    expect(actuator.startCount).toBe(0);
    expect(actuator.twists).toHaveLength(0);
    expect(actuator.stopCount).toBe(0);
    expect(ros.publishers).toHaveLength(0);
    await platform.close();
    expect(actuator.closeCount).toBe(0);
  });
});

describe("DirectRosActuatorChannel", () => {
  it("owns the only actuator publisher lease and uses exact command topics/QoS", async () => {
    const ros = new FakeRosPort();
    const authority = new ActuatorAuthority();
    const first = new DirectRosActuatorChannel(ros, "first", authority);
    const second = new DirectRosActuatorChannel(ros, "second", authority);

    await first.start();
    await expect(second.start()).rejects.toThrow("already owned");
    expect(authority.ownerId).toBe("first");
    expect(ros.publishers.map(({ topic }) => topic.name)).toEqual([
      G1_TOPICS.commandVelocity.name,
      G1_TOPICS.jointCommand.name,
    ]);
    expect(ros.publishers.every(({ topic }) =>
      topic.qos.reliability === "reliable" && topic.qos.depth === 10)).toBe(true);

    await first.close();
    expect(authority.ownerId).toBeUndefined();
    await second.start();
    expect(authority.ownerId).toBe("second");
    await second.close();
    expect(authority.ownerId).toBeUndefined();
  });
});
