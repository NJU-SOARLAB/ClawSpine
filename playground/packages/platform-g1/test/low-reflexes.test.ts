import { describe, expect, it } from "vitest";
import {
  createG1LowReflexes,
  ImmediateZeroAndStandTool,
  TurnToLowReflex,
  WalkToLowReflex,
} from "../src/low-reflexes.js";
import { MotionCoordinator } from "../src/motion-coordinator.js";
import { G1SensorStore, SensorUnavailableError } from "../src/sensor-store.js";
import {
  AdvancingClock,
  asObject,
  BlockingClock,
  FakeActuator,
  odometry,
  toolContext,
} from "./helpers.js";

describe("G1 low reflexes", () => {
  it("walks in body coordinates at 50Hz and emits 25/50/75% plus completion", async () => {
    const clock = new AdvancingClock();
    const actuator = new FakeActuator();
    const sensors = new G1SensorStore(clock);
    let x = 10;
    let y = 20;
    let yaw = Math.PI / 2;
    sensors.update("odometry", odometry(x, y, yaw));
    clock.onSleep = (ms) => {
      const command = actuator.twists.at(-1)!;
      const dt = ms / 1_000;
      x += (Math.cos(yaw) * command.linear.x - Math.sin(yaw) * command.linear.y) * dt;
      y += (Math.sin(yaw) * command.linear.x + Math.cos(yaw) * command.linear.y) * dt;
      yaw += command.angular.z * dt;
      sensors.update("odometry", odometry(x, y, yaw));
    };
    const walk = new WalkToLowReflex({ sensors, actuator, clock });
    const { context, events } = toolContext("walk_to");

    const output = asObject(await walk.execute({ x: 1, y: 0, speed: 0.8 }, context));

    expect(output.reached).toBe(true);
    const target = output.target_world_m as number[];
    expect(target[0]).toBeCloseTo(10, 6);
    expect(target[1]).toBeCloseTo(21, 6);
    expect(y).toBeGreaterThan(20.8);
    expect(clock.sleeps.length).toBeGreaterThan(0);
    expect(clock.sleeps.every((period) => period === 20)).toBe(true);
    expect(events.filter(({ type }) => type === "walk_progress").map(({ payload }) =>
      payload.milestone)).toEqual([0.25, 0.5, 0.75]);
    expect(events.at(-1)?.type).toBe("walk_completed");
    expect(actuator.stopCount).toBe(1);
  });

  it("turns left with closed-loop odometry and emits progress/completion", async () => {
    const clock = new AdvancingClock();
    const actuator = new FakeActuator();
    const sensors = new G1SensorStore(clock);
    let yaw = 0;
    sensors.update("odometry", odometry(0, 0, yaw));
    clock.onSleep = (ms) => {
      yaw += actuator.twists.at(-1)!.angular.z * ms / 1_000;
      sensors.update("odometry", odometry(0, 0, yaw));
    };
    const turn = new TurnToLowReflex({ sensors, actuator, clock });
    const { context, events } = toolContext("turn_to");

    const output = asObject(await turn.execute({ angle: 90, speed: 0.8 }, context));

    expect(output.reached).toBe(true);
    expect(actuator.twists[0]!.angular.z).toBeGreaterThan(0);
    expect(output.target_yaw_deg).toBeCloseTo(90, 6);
    expect(output.yaw_error_deg as number).toBeLessThan(5);
    expect(events.filter(({ type }) => type === "turn_progress").map(({ payload }) =>
      payload.milestone)).toEqual([0.25, 0.5, 0.75]);
    expect(events.at(-1)?.type).toBe("turn_completed");
    expect(clock.sleeps.every((period) => period === 20)).toBe(true);
  });

  it("emits a failed terminal event when closed-loop walking times out", async () => {
    const clock = new AdvancingClock();
    const actuator = new FakeActuator();
    const sensors = new G1SensorStore(clock);
    sensors.update("odometry", odometry(0, 0, 0));
    const walk = new WalkToLowReflex({
      sensors,
      actuator,
      clock,
      walkTimeoutMs: 60,
    });
    const { context, events } = toolContext("walk_to");

    const output = asObject(await walk.execute({ x: 1, y: 0 }, context));

    expect(output.reached).toBe(false);
    expect(actuator.twists).toHaveLength(3);
    expect(events.at(-1)?.type).toBe("walk_failed");
    expect(actuator.stopCount).toBe(1);
  });

  it("fails safely without odometry", async () => {
    const clock = new AdvancingClock();
    const actuator = new FakeActuator();
    const walk = new WalkToLowReflex({
      sensors: new G1SensorStore(clock),
      actuator,
      clock,
      odometryWaitMs: 0,
    });
    const { context, events } = toolContext("walk_to");

    await expect(walk.execute({ x: 1, y: 0 }, context)).rejects.toBeInstanceOf(
      SensorUnavailableError,
    );
    expect(actuator.stopCount).toBe(1);
    expect(events.at(-1)?.type).toBe("walk_failed");
  });

  it("reports a critical failure instead of completion when zero/stand fails", async () => {
    const clock = new AdvancingClock();
    const actuator = new FakeActuator();
    actuator.onStop = () => {
      throw new Error("joint controller offline");
    };
    const sensors = new G1SensorStore(clock);
    sensors.update("odometry", odometry(0, 0, 0));
    const walk = new WalkToLowReflex({ sensors, actuator, clock });
    const { context, events } = toolContext("walk_to");

    await expect(walk.execute({ x: 0, y: 0 }, context)).rejects.toThrow(
      "joint controller offline",
    );
    expect(events.at(-1)).toMatchObject({
      type: "walk_failed",
      severity: "critical",
    });
    expect(events.some(({ type }) => type === "walk_completed")).toBe(false);
  });

  it("does not settle cancellation until the physical stop promise settles", async () => {
    const clock = new BlockingClock();
    const actuator = new FakeActuator();
    const sensors = new G1SensorStore(clock);
    sensors.update("odometry", odometry(0, 0, 0));
    const firstCommand = deferred<void>();
    const physicalStop = deferred<void>();
    actuator.onTwist = () => firstCommand.resolve();
    actuator.onStop = () => physicalStop.promise;
    const walk = new WalkToLowReflex({ sensors, actuator, clock });
    const controller = new AbortController();
    const cancellation = new Error("operator cancelled");
    const { context, events } = toolContext("walk_to", controller.signal);
    let settled = false;

    const execution = walk.execute({ x: 1, y: 0 }, context).finally(() => {
      settled = true;
    });
    await firstCommand.promise;
    controller.abort(cancellation);
    await waitUntil(() => actuator.stopCount === 1);

    expect(settled).toBe(false);
    physicalStop.resolve();
    await expect(execution).rejects.toBe(cancellation);
    expect(settled).toBe(true);
    expect(events.at(-1)?.type).toBe("walk_cancelled");
  });

  it("makes immediate zero/stand interrupt and drain the active low reflex", async () => {
    const clock = new BlockingClock();
    const actuator = new FakeActuator();
    const sensors = new G1SensorStore(clock);
    sensors.update("odometry", odometry(0, 0, 0));
    const firstCommand = deferred<void>();
    actuator.onTwist = () => firstCommand.resolve();
    const coordinator = new MotionCoordinator();
    const [walkRegistration] = createG1LowReflexes({
      sensors,
      actuator,
      clock,
      motionCoordinator: coordinator,
    });
    const stop = new ImmediateZeroAndStandTool({ actuator, motionCoordinator: coordinator });
    expect(stop.descriptor.isConcurrencySafe).toBe(false);
    const walkExecution = walkRegistration!.handler.execute(
      { x: 1, y: 0 },
      toolContext("walk_to").context,
    );
    await firstCommand.promise;

    const stopResult = await stop.execute({}, toolContext("zero_and_stand").context);
    const walkResult = await walkExecution;

    expect(stopResult).toMatchObject({ stopped: true, published: true });
    expect(walkResult).toMatchObject({ cancelled: true, reached: false });
    expect(actuator.stopCount).toBe(2);
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not met");
}
