import { describe, expect, it } from "vitest";

import {
  BoundedEventQueue,
  EventQueueWaitAbortedError,
  type RobotEvent,
  type RobotEventSeverity,
} from "../src/index.js";

function event(
  eventId: string,
  severity: RobotEventSeverity = "info",
  coalesceKey?: string,
): RobotEvent {
  return {
    eventId,
    type: "test.event",
    severity,
    source: { kind: "system", id: "test" },
    timestampMs: Number(eventId.replace(/\D/g, "")) || 0,
    payload: { value: eventId },
    ...(coalesceKey === undefined ? {} : { coalesceKey }),
  };
}

describe("BoundedEventQueue", () => {
  it("coalesces progress by key and keeps the newest payload", () => {
    const queue = new BoundedEventQueue(2);
    queue.enqueue(event("p1", "info", "navigation"));
    const result = queue.enqueue(event("p2", "info", "navigation"));

    expect(result.status).toBe("coalesced");
    expect(result.droppedEvent?.eventId).toBe("p1");
    expect(queue.size).toBe(1);
    expect(queue.dequeue()?.eventId).toBe("p2");
    expect(queue.stats.coalesced).toBe(1);
  });

  it("sheds progress then normal traffic, while critical events never drop", () => {
    const queue = new BoundedEventQueue(2);
    queue.enqueue(event("progress", "info", "pose"));
    queue.enqueue(event("normal"));

    const firstCritical = queue.enqueue(event("critical-1", "critical"));
    expect(firstCritical.droppedEvent?.eventId).toBe("progress");
    const secondCritical = queue.enqueue(event("critical-2", "critical"));
    expect(secondCritical.droppedEvent?.eventId).toBe("normal");
    const overflow = queue.enqueue(event("critical-3", "critical"));

    expect(overflow.status).toBe("enqueued_overflow");
    expect(queue.size).toBe(3);
    expect(queue.drain().map(({ eventId }) => eventId)).toEqual([
      "critical-1",
      "critical-2",
      "critical-3",
    ]);
    expect(queue.stats.criticalOverflows).toBe(1);
  });

  it("drops new best-effort traffic when no progress item can be reclaimed", () => {
    const queue = new BoundedEventQueue(1);
    queue.enqueue(event("normal-1"));
    const result = queue.enqueue(event("normal-2"));

    expect(result).toMatchObject({ status: "dropped" });
    expect(result.droppedEvent?.eventId).toBe("normal-2");
    expect(queue.dequeue()?.eventId).toBe("normal-1");
  });

  it("delivers directly to an async waiter and supports aborting a waiter", async () => {
    const queue = new BoundedEventQueue(1);
    const pending = queue.next();
    queue.enqueue(event("direct"));
    await expect(pending).resolves.toMatchObject({ eventId: "direct" });
    expect(queue.size).toBe(0);

    const controller = new AbortController();
    const aborted = queue.next(controller.signal);
    controller.abort("test complete");
    await expect(aborted).rejects.toBeInstanceOf(EventQueueWaitAbortedError);
    expect(queue.stats.waitingConsumers).toBe(0);
  });
});
