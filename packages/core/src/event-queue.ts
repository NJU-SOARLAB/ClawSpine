import { cloneJson, type EventEnqueueResult, type RobotEvent } from "./types.js";

export interface EventQueueStats {
  readonly capacity: number;
  readonly size: number;
  readonly waitingConsumers: number;
  readonly enqueued: number;
  readonly delivered: number;
  readonly coalesced: number;
  readonly dropped: number;
  readonly criticalOverflows: number;
}

interface MutableStats {
  enqueued: number;
  delivered: number;
  coalesced: number;
  dropped: number;
  criticalOverflows: number;
}

interface Waiter {
  readonly resolve: (event: RobotEvent) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

export class EventQueueWaitAbortedError extends Error {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super("Waiting for a domain event was aborted", { cause: reason });
    this.name = "EventQueueWaitAbortedError";
    this.reason = reason;
  }
}

/**
 * Bounded delivery queue for agent-facing events.
 *
 * Critical events are never dropped. Progress updates coalesce by key, and
 * normal traffic sheds progress first when the queue is saturated.
 */
export class BoundedEventQueue {
  readonly #capacity: number;
  readonly #items: RobotEvent[] = [];
  readonly #waiters: Waiter[] = [];
  readonly #stats: MutableStats = {
    enqueued: 0,
    delivered: 0,
    coalesced: 0,
    dropped: 0,
    criticalOverflows: 0,
  };

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive safe integer");
    }
    this.#capacity = capacity;
  }

  get size(): number {
    return this.#items.length;
  }

  get stats(): EventQueueStats {
    return {
      capacity: this.#capacity,
      size: this.#items.length,
      waitingConsumers: this.#waiters.length,
      ...this.#stats,
    };
  }

  enqueue(input: RobotEvent): EventEnqueueResult {
    const event = cloneEvent(input);
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      this.#detachWaiter(waiter);
      this.#stats.enqueued += 1;
      this.#stats.delivered += 1;
      waiter.resolve(event);
      return { status: "enqueued" };
    }

    if (isProgress(event)) {
      const existingIndex = this.#items.findIndex(
        (candidate) =>
          isProgress(candidate) &&
          candidate.coalesceKey === event.coalesceKey,
      );
      if (existingIndex >= 0) {
        const droppedEvent = this.#items[existingIndex]!;
        this.#items[existingIndex] = event;
        this.#stats.coalesced += 1;
        return { status: "coalesced", droppedEvent: cloneEvent(droppedEvent) };
      }
    }

    if (this.#items.length < this.#capacity) {
      this.#items.push(event);
      this.#stats.enqueued += 1;
      return { status: "enqueued" };
    }

    if (isCritical(event)) {
      const evictionIndex = this.#findEvictionCandidate();
      if (evictionIndex >= 0) {
        const [droppedEvent] = this.#items.splice(evictionIndex, 1);
        this.#items.push(event);
        this.#stats.enqueued += 1;
        this.#stats.dropped += 1;
        return {
          status: "enqueued",
          ...(droppedEvent === undefined ? {} : { droppedEvent: cloneEvent(droppedEvent) }),
        };
      }
      this.#items.push(event);
      this.#stats.enqueued += 1;
      this.#stats.criticalOverflows += 1;
      return { status: "enqueued_overflow" };
    }

    if (!isProgress(event)) {
      const progressIndex = this.#items.findIndex(
        (candidate) => isProgress(candidate),
      );
      if (progressIndex >= 0) {
        const [droppedEvent] = this.#items.splice(progressIndex, 1);
        this.#items.push(event);
        this.#stats.enqueued += 1;
        this.#stats.dropped += 1;
        return {
          status: "enqueued",
          ...(droppedEvent === undefined ? {} : { droppedEvent: cloneEvent(droppedEvent) }),
        };
      }
    }

    this.#stats.dropped += 1;
    return { status: "dropped", droppedEvent: event };
  }

  dequeue(): RobotEvent | undefined {
    const event = this.#items.shift();
    if (event !== undefined) {
      this.#stats.delivered += 1;
      return cloneEvent(event);
    }
    return undefined;
  }

  drain(maxItems = Number.POSITIVE_INFINITY): RobotEvent[] {
    if (maxItems < 0 || Number.isNaN(maxItems)) {
      throw new RangeError("maxItems must be non-negative");
    }
    const count = Math.min(Math.floor(maxItems), this.#items.length);
    const drained = this.#items.splice(0, count).map(cloneEvent);
    this.#stats.delivered += drained.length;
    return drained;
  }

  next(signal?: AbortSignal): Promise<RobotEvent> {
    const event = this.dequeue();
    if (event !== undefined) {
      return Promise.resolve(event);
    }
    if (signal?.aborted === true) {
      return Promise.reject(new EventQueueWaitAbortedError(signal.reason));
    }

    return new Promise<RobotEvent>((resolve, reject) => {
      let waiter: Waiter;
      const onAbort = (): void => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) {
          this.#waiters.splice(index, 1);
        }
        reject(new EventQueueWaitAbortedError(signal?.reason));
      };
      waiter = {
        resolve,
        reject,
        ...(signal === undefined ? {} : { signal, onAbort }),
      };
      this.#waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #findEvictionCandidate(): number {
    const progressIndex = this.#items.findIndex(
      (candidate) => isProgress(candidate),
    );
    if (progressIndex >= 0) {
      return progressIndex;
    }
    return this.#items.findIndex((candidate) => !isCritical(candidate));
  }

  #detachWaiter(waiter: Waiter): void {
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }
}

function cloneEvent(event: RobotEvent): RobotEvent {
  return { ...event, payload: cloneJson(event.payload) };
}

function isCritical(event: RobotEvent): boolean {
  return event.severity === "critical";
}

function isProgress(event: RobotEvent): boolean {
  return !isCritical(event) && event.coalesceKey !== undefined;
}
