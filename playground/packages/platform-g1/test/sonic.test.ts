import { describe, expect, it } from "vitest";
import { processActuatorAuthority, ActuatorAuthority } from "../src/actuator.js";
import {
  assertValidSonicControlGoal,
  encodeSonicControlGoal,
  postureForHeight,
  SonicCommandValidationError,
  SONIC_DEFAULT_BASE_HEIGHT_M,
  sonicControlGoalMap,
  sonicGoalFromTwist,
  sonicStopGoal,
  type SonicControlGoal,
} from "../src/sonic/control-goal.js";
import { SonicActuatorChannel } from "../src/sonic/channel.js";
import { encodeMsgpack, MsgpackEncodeError } from "../src/sonic/msgpack.js";
import type {
  ByteMultiArrayMessage,
  Clock,
  RosPort,
  RosPublisher,
  RosTopic,
  TwistMessage,
} from "../src/ros-port.js";
import { G1_TOPICS } from "../src/topics.js";
import { WatchdogController, WatchdogLeaseError } from "../src/watchdog/controller.js";
import { parseWatchdogRequest } from "../src/watchdog/protocol.js";

/** Reference decoder: only the subset the encoder emits. */
function decodeMsgpack(bytes: Uint8Array): unknown {
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const next = (): unknown => {
    const tag = bytes[offset++]!;
    if (tag === 0xc2) return false;
    if (tag === 0xc3) return true;
    if (tag === 0xcb) {
      const value = view.getFloat64(offset, false);
      offset += 8;
      return value;
    }
    if ((tag & 0xe0) === 0xa0) return readString(tag & 0x1f);
    if (tag === 0xd9) return readString(bytes[offset++]!);
    if ((tag & 0xf0) === 0x90) return readArray(tag & 0x0f);
    if (tag === 0xdc) return readArray(readUint16());
    if ((tag & 0xf0) === 0x80) return readMap(tag & 0x0f);
    if (tag === 0xde) return readMap(readUint16());
    throw new Error(`unsupported tag 0x${tag.toString(16)}`);
  };
  const readUint16 = (): number => {
    const value = view.getUint16(offset, false);
    offset += 2;
    return value;
  };
  const readString = (length: number): string => {
    const value = new TextDecoder().decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  };
  const readArray = (length: number): unknown[] =>
    Array.from({ length }, () => next());
  const readMap = (length: number): Record<string, unknown> => {
    const result: Record<string, unknown> = {};
    for (let index = 0; index < length; index++) {
      const key = next() as string;
      result[key] = next();
    }
    return result;
  };
  const decoded = next();
  if (offset !== bytes.byteLength) throw new Error("trailing bytes after the msgpack value");
  return decoded;
}

class FakeRosPort implements RosPort {
  readonly published: ByteMultiArrayMessage[] = [];
  closedPublishers = 0;

  async start(): Promise<void> {
    // Nothing to initialize for the in-memory port.
  }

  async subscribe(): Promise<{ close(): void }> {
    return { close: () => undefined };
  }

  async createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>> {
    return {
      topic,
      publish: (message: T) => {
        this.published.push(message as unknown as ByteMultiArrayMessage);
      },
      close: () => {
        this.closedPublishers += 1;
      },
    };
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

const fixedClock: Clock = {
  nowMs: () => 1_700_000_000_500,
  sleep: async () => undefined,
};

function twist(x = 0, y = 0, yaw = 0): TwistMessage {
  return { linear: { x, y, z: 0 }, angular: { x: 0, y: 0, z: yaw } };
}

function goal(overrides: Partial<SonicControlGoal> = {}): SonicControlGoal {
  return {
    linearXMs: 0.4,
    linearYMs: 0,
    angularZRadS: 0.2,
    baseHeightM: SONIC_DEFAULT_BASE_HEIGHT_M,
    locomotionMode: "commanded-speed",
    togglePolicyAction: false,
    rosTimestampSeconds: 1_700_000_000.5,
    ...overrides,
  };
}

describe("SONIC msgpack encoding", () => {
  it("round-trips every value shape the control goal uses", () => {
    const value = {
      navigate_cmd: [0.4, -0.1, 0.2],
      valid: true,
      stopped: false,
      locomotion_mode: 1,
      name: "g1",
    };

    expect(decodeMsgpack(encodeMsgpack(value))).toEqual(value);
  });

  it("uses map16 and array16 above the fix-format bound", () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index < 20; index++) wide[`k${index}`] = index;
    const long = Array.from({ length: 20 }, (_unused, index) => index);

    expect(encodeMsgpack(wide)[0]).toBe(0xde);
    expect(encodeMsgpack(long)[0]).toBe(0xdc);
    expect(decodeMsgpack(encodeMsgpack(wide))).toEqual(wide);
    expect(decodeMsgpack(encodeMsgpack(long))).toEqual(long);
  });

  it("refuses a non-finite number instead of encoding it into a robot command", () => {
    expect(() => encodeMsgpack({ navigate_cmd: [Number.NaN, 0, 0] })).toThrow(MsgpackEncodeError);
    expect(() => encodeMsgpack({ speed: Number.POSITIVE_INFINITY })).toThrow(/non-finite/);
  });
});

describe("SONIC control goal", () => {
  it("emits every documented ControlGoalMsg field with the deployment's types", () => {
    const map = sonicControlGoalMap(goal({ locomotionMode: "default-speed" }));

    expect(Object.keys(map).sort()).toEqual([
      "base_height_command",
      "head_after_ik",
      "left_hand_joint",
      "left_wrist",
      "left_wrist_after_ik",
      "locomotion_mode",
      "navigate_cmd",
      "right_hand_joint",
      "right_wrist",
      "right_wrist_after_ik",
      "ros_timestamp",
      "toggle_policy_action",
      "valid",
      "wrist_pose",
    ]);
    expect(map.navigate_cmd).toEqual([0.4, 0, 0.2]);
    expect(map.locomotion_mode).toBe(1);
    expect(map.valid).toBe(true);
    expect((map.left_wrist_after_ik as readonly number[]).length).toBe(16);
    expect((map.wrist_pose as readonly number[]).length).toBe(14);
    expect((map.left_hand_joint as readonly number[]).length).toBe(7);
    expect(decodeMsgpack(encodeSonicControlGoal(goal()))).toMatchObject({
      navigate_cmd: [0.4, 0, 0.2],
      base_height_command: SONIC_DEFAULT_BASE_HEIGHT_M,
      valid: true,
    });
  });

  it("keeps the same velocity envelope the cmd_vel path enforces", () => {
    expect(() => assertValidSonicControlGoal(goal({ linearXMs: 1.6 }))).toThrow(/1.5 m\/s/);
    expect(() => assertValidSonicControlGoal(goal({ angularZRadS: -1.6 }))).toThrow(/1.5 rad\/s/);
    expect(() => assertValidSonicControlGoal(goal({ linearXMs: Number.NaN })))
      .toThrow(SonicCommandValidationError);
  });

  it("maps heights onto SONIC's posture bands and rejects gaps", () => {
    expect(postureForHeight(0.78)).toBe("walk");
    expect(postureForHeight(0.6)).toBe("squat");
    expect(postureForHeight(0.3)).toBe("kneel");
    expect(postureForHeight(0.05)).toBeUndefined();
    expect(() => assertValidSonicControlGoal(goal({ baseHeightM: 0.05 })))
      .toThrow(/outside every SONIC posture band/);
  });

  it("refuses base velocity while a static posture is commanded", () => {
    expect(() => assertValidSonicControlGoal(goal({ baseHeightM: 0.6 })))
      .toThrow(/only valid in the WALK height band/);
    expect(() => assertValidSonicControlGoal(goal({
      baseHeightM: 0.6,
      linearXMs: 0,
      angularZRadS: 0,
    }))).not.toThrow();
  });

  it("translates a Twist without granting new degrees of freedom", () => {
    const translated = sonicGoalFromTwist(twist(0.5, -0.2, 0.3), {
      rosTimestampSeconds: 12.5,
    });

    expect(translated).toMatchObject({
      linearXMs: 0.5,
      linearYMs: -0.2,
      angularZRadS: 0.3,
      baseHeightM: SONIC_DEFAULT_BASE_HEIGHT_M,
      locomotionMode: "commanded-speed",
      togglePolicyAction: false,
    });
    expect(() => sonicGoalFromTwist(
      { linear: { x: 0, y: 0, z: 0.2 }, angular: { x: 0, y: 0, z: 0 } },
      { rosTimestampSeconds: 1 },
    )).toThrow(/only support linear x\/y and angular z/);
  });

  it("stops with zero velocity at the nominal walk height", () => {
    const stop = sonicStopGoal(9);

    expect(stop).toEqual({
      linearXMs: 0,
      linearYMs: 0,
      angularZRadS: 0,
      baseHeightM: SONIC_DEFAULT_BASE_HEIGHT_M,
      locomotionMode: "commanded-speed",
      togglePolicyAction: false,
      rosTimestampSeconds: 9,
    });
    expect(postureForHeight(stop.baseHeightM)).toBe("walk");
  });
});

describe("SONIC actuator channel", () => {
  it("publishes msgpack ControlGoalMsg on the deployment's topic", async () => {
    const ros = new FakeRosPort();
    const channel = new SonicActuatorChannel({
      ros,
      authority: new ActuatorAuthority(),
      clock: fixedClock,
    });
    await channel.start();
    await channel.sendTwist(twist(0.3, 0, -0.1));

    expect(G1_TOPICS.sonicControlGoal.name).toBe("ControlPolicy/upper_body_pose");
    expect(G1_TOPICS.sonicControlGoal.type).toBe("std_msgs/msg/ByteMultiArray");
    expect(ros.published).toHaveLength(1);
    const decoded = decodeMsgpack(ros.published[0]!.data as Uint8Array) as Record<string, unknown>;
    expect(decoded.navigate_cmd).toEqual([0.3, 0, -0.1]);
    expect(decoded.ros_timestamp).toBeCloseTo(1_700_000_000.5, 6);
  });

  it("rejects joint commands rather than letting a caller believe they applied", async () => {
    const ros = new FakeRosPort();
    const channel = new SonicActuatorChannel({
      ros,
      authority: new ActuatorAuthority(),
      clock: fixedClock,
    });
    await channel.start();

    await expect(channel.sendJointCommand({
      name: ["left_knee"],
      position: [0.4],
      velocity: [],
      effort: [],
    })).rejects.toThrow(/SONIC owns joint-level control/);
    expect(ros.published).toHaveLength(0);
  });

  it("stops with a zero-velocity goal and releases the single actuator authority", async () => {
    const ros = new FakeRosPort();
    const authority = new ActuatorAuthority();
    const channel = new SonicActuatorChannel({ ros, authority, clock: fixedClock });
    await channel.start();
    await channel.zeroAndStand();
    const stop = decodeMsgpack(ros.published[0]!.data as Uint8Array) as Record<string, unknown>;
    await channel.close();

    expect(stop.navigate_cmd).toEqual([0, 0, 0]);
    expect(stop.base_height_command).toBe(SONIC_DEFAULT_BASE_HEIGHT_M);
    expect(ros.published).toHaveLength(2);
    expect(authority.ownerId).toBeUndefined();
    expect(ros.closedPublishers).toBe(1);
  });

  it("shares the one process actuator authority with the velocity channel", async () => {
    const ros = new FakeRosPort();
    const channel = new SonicActuatorChannel({ ros, clock: fixedClock });
    await channel.start();
    try {
      const second = new SonicActuatorChannel({ ros, clock: fixedClock });
      await expect(second.start()).rejects.toThrow(/already owned by/);
      expect(processActuatorAuthority.ownerId).toBe(channel.ownerId);
    } finally {
      await channel.close();
    }
  });
});

describe("watchdog SONIC path", () => {
  it("accepts a sonic request and re-validates the goal in the publisher process", async () => {
    const ros = new FakeRosPort();
    const channel = new SonicActuatorChannel({
      ros,
      authority: new ActuatorAuthority(),
      clock: fixedClock,
    });
    await channel.start();
    const controller = new WatchdogController(channel);
    controller.acquire("lease-1", "owner-1", 0);

    const request = parseWatchdogRequest(JSON.stringify({
      requestId: "r1",
      leaseId: "lease-1",
      type: "sonic",
      goal: goal(),
    }));
    expect(request.type).toBe("sonic");
    await controller.sendSonicControlGoal("lease-1", goal(), 10);

    expect(ros.published).toHaveLength(1);
    // An out-of-envelope goal is refused by the process that owns the publisher.
    await expect(controller.sendSonicControlGoal("lease-1", goal({ linearXMs: 9 }), 20))
      .rejects.toThrow(SonicCommandValidationError);
    expect(ros.published).toHaveLength(1);
  });

  it("refuses a sonic request on a velocity-only watchdog", async () => {
    const stopped: string[] = [];
    const controller = new WatchdogController({
      ownerId: "cmd-vel",
      start: async () => undefined,
      sendTwist: async () => undefined,
      sendJointCommand: async () => undefined,
      heartbeat: async () => undefined,
      zeroAndStand: async () => {
        stopped.push("zeroAndStand");
      },
      close: async () => undefined,
    });
    controller.acquire("lease-1", "owner-1", 0);

    await expect(controller.sendSonicControlGoal("lease-1", goal(), 5))
      .rejects.toThrow(WatchdogLeaseError);
    await controller.release("lease-1");
    expect(stopped).toEqual(["zeroAndStand"]);
  });

  it("rejects a malformed sonic request before it reaches the controller", () => {
    expect(() => parseWatchdogRequest(JSON.stringify({
      requestId: "r1",
      leaseId: "lease-1",
      type: "sonic",
    }))).toThrow(/goal is required/);
    expect(() => parseWatchdogRequest(JSON.stringify({
      requestId: "r1",
      leaseId: "lease-1",
      type: "sonic",
      goal: [1, 2, 3],
    }))).toThrow(/goal is required/);
  });
});
