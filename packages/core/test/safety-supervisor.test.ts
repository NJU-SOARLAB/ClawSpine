import { describe, expect, it, vi } from "vitest";
import {
  SafetyStateMachine,
  SafetySupervisor,
  type SafetyExecutionPort,
  type SafetyHealthPort,
  type SafetyStopPort,
} from "../src/index.js";

function fixture() {
  let now = 0;
  const state = new SafetyStateMachine({ initialState: "ACTIVE", now: () => now });
  const execution: SafetyExecutionPort = {
    activeCount: 0,
    arbitrator: { activeCount: 0, pendingCount: 0 },
    cancelAll: vi.fn(() => 0),
  };
  const stop: SafetyStopPort = {
    emergencyStop: vi.fn(),
    holdIdle: vi.fn(),
  };
  const health: SafetyHealthPort = {
    probe: vi.fn(async () => ({ healthy: true, topicsFresh: true })),
  };
  const supervisor = new SafetySupervisor({
    state,
    execution,
    stop,
    health,
    autoSchedule: false,
  });
  return { supervisor, state, execution, stop, health, advance: (ms: number) => { now += ms; } };
}

describe("SafetySupervisor", () => {
  it("invokes the independent stop synchronously and closes the actuator state", async () => {
    const subject = fixture();
    const stop = subject.supervisor.enterFailStop("provider unavailable");

    expect(subject.stop.emergencyStop).toHaveBeenCalledWith("provider unavailable");
    expect(subject.execution.cancelAll).toHaveBeenCalledOnce();
    expect(subject.supervisor.snapshot.state).toBe("FAIL_STOP");
    await stop;
  });

  it("requires five one-second probes and a two-second idle hold", async () => {
    const subject = fixture();
    await subject.supervisor.enterFailStop("agent loop timeout");

    for (let index = 1; index <= 5; index += 1) {
      subject.advance(1_000);
      await subject.supervisor.runRecoveryProbe();
      expect(subject.supervisor.snapshot.consecutiveHealthyProbes).toBe(index);
    }
    expect(subject.supervisor.snapshot.state).toBe("RECOVERING");

    subject.advance(1_999);
    await subject.supervisor.runRecoveryProbe();
    expect(subject.supervisor.snapshot.state).toBe("RECOVERING");

    subject.advance(1);
    await subject.supervisor.runRecoveryProbe();
    expect(subject.supervisor.snapshot.state).toBe("ACTIVE");
    expect(subject.stop.holdIdle).toHaveBeenCalled();
  });

  it("resets the healthy streak when resources or topics remain unsafe", async () => {
    const subject = fixture();
    await subject.supervisor.enterFailStop("topic stale");
    subject.advance(1_000);
    await subject.supervisor.runRecoveryProbe();
    expect(subject.supervisor.snapshot.consecutiveHealthyProbes).toBe(1);

    Object.defineProperty(subject.execution.arbitrator, "activeCount", { value: 1 });
    subject.advance(1_000);
    await subject.supervisor.runRecoveryProbe();
    expect(subject.supervisor.snapshot.state).toBe("FAIL_STOP");
    expect(subject.supervisor.snapshot.consecutiveHealthyProbes).toBe(0);
  });

  it("never auto-recovers an explicit emergency latch", async () => {
    const subject = fixture();
    await subject.supervisor.latchEmergency("fall detected");
    expect(subject.supervisor.snapshot.state).toBe("ESTOP_LATCHED");

    subject.advance(10_000);
    await subject.supervisor.runRecoveryProbe();
    expect(subject.health.probe).not.toHaveBeenCalled();
    expect(subject.supervisor.snapshot.state).toBe("ESTOP_LATCHED");

    subject.supervisor.manualReset("operator reset");
    expect(subject.supervisor.snapshot.state).toBe("BOOTING");

    for (let index = 1; index <= 5; index += 1) {
      subject.advance(1_000);
      await subject.supervisor.runBootValidationProbe();
      if (index < 5) expect(subject.supervisor.snapshot.state).toBe("BOOTING");
    }
    expect(subject.supervisor.snapshot.state).toBe("ACTIVE");
  });

  it("schedules boot validation on startup and after a manual reset", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const execution: SafetyExecutionPort = {
      activeCount: 0,
      arbitrator: { activeCount: 0, pendingCount: 0 },
      cancelAll: vi.fn(() => 0),
    };
    const stop: SafetyStopPort = {
      emergencyStop: vi.fn(),
      holdIdle: vi.fn(),
    };
    const health: SafetyHealthPort = {
      probe: vi.fn(async () => ({ healthy: true, topicsFresh: true })),
    };
    const state = new SafetyStateMachine({ now: Date.now });
    const supervisor = new SafetySupervisor({ state, execution, stop, health });
    try {
      for (let index = 0; index < 5; index += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(supervisor.snapshot.state).toBe("ACTIVE");
      expect(health.probe).toHaveBeenCalledTimes(5);

      await supervisor.latchEmergency("operator e-stop");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(supervisor.snapshot.state).toBe("ESTOP_LATCHED");
      expect(health.probe).toHaveBeenCalledTimes(5);

      supervisor.manualReset("inspection complete");
      for (let index = 0; index < 5; index += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(supervisor.snapshot.state).toBe("ACTIVE");
      expect(health.probe).toHaveBeenCalledTimes(10);
    } finally {
      supervisor.dispose();
      vi.useRealTimers();
    }
  });

  it("does not count a health result started before an emergency/reset cycle", async () => {
    let resolveHealth!: (value: { healthy: boolean; topicsFresh: boolean }) => void;
    const state = new SafetyStateMachine({ now: () => 0 });
    const execution: SafetyExecutionPort = {
      activeCount: 0,
      arbitrator: { activeCount: 0, pendingCount: 0 },
      cancelAll: vi.fn(() => 0),
    };
    const supervisor = new SafetySupervisor({
      state,
      execution,
      stop: { emergencyStop: vi.fn(), holdIdle: vi.fn() },
      health: {
        probe: vi.fn(() => new Promise<{ healthy: boolean; topicsFresh: boolean }>(
          (resolve) => { resolveHealth = resolve; },
        )),
      },
      autoSchedule: false,
    });

    const staleProbe = supervisor.runBootValidationProbe();
    await supervisor.latchEmergency("e-stop during probe");
    supervisor.manualReset("operator inspected robot");
    resolveHealth({ healthy: true, topicsFresh: true });
    await staleProbe;

    expect(supervisor.snapshot).toMatchObject({
      state: "BOOTING",
      consecutiveHealthyProbes: 0,
    });
  });
});
