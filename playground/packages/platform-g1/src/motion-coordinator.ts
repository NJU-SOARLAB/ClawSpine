import type { ActuatorChannel } from "./actuator.js";

export class MotionAlreadyActiveError extends Error {
  constructor() {
    super("A G1 low-reflex motion is already active");
    this.name = "MotionAlreadyActiveError";
  }
}

export class MotionInterruptedError extends Error {
  constructor(message = "G1 motion was interrupted by immediate zero/stand") {
    super(message);
    this.name = "MotionInterruptedError";
  }
}

export interface MotionSession {
  readonly signal: AbortSignal;
  finish(): void;
}

interface ActiveMotion {
  readonly controller: AbortController;
  readonly drained: Promise<void>;
  readonly resolveDrained: () => void;
}

/** Coordinates emergency stop with a concurrently running low reflex. */
export class MotionCoordinator {
  #active: ActiveMotion | undefined;

  begin(parentSignal: AbortSignal): MotionSession {
    if (this.#active !== undefined) throw new MotionAlreadyActiveError();
    const controller = new AbortController();
    let resolveDrained!: () => void;
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });
    const active: ActiveMotion = { controller, drained, resolveDrained };
    this.#active = active;

    const onParentAbort = (): void => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });

    let finished = false;
    return {
      signal: controller.signal,
      finish: () => {
        if (finished) return;
        finished = true;
        parentSignal.removeEventListener("abort", onParentAbort);
        if (this.#active === active) this.#active = undefined;
        resolveDrained();
      },
    };
  }

  /**
   * Publishes a stop immediately, then waits until the interrupted handler has
   * run its own zero/stand finally block. No motion command can outlive return.
   */
  async stopNow(actuator: ActuatorChannel): Promise<void> {
    const active = this.#active;
    active?.controller.abort(new MotionInterruptedError());
    await actuator.zeroAndStand();
    await active?.drained;
  }
}
