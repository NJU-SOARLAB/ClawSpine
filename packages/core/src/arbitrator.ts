import { priorityRank } from "./types.js";
import type {
  CancellationReason,
  CommandId,
  PriorityTier,
  ResourceName,
} from "./types.js";

export interface ArbitrationRequest {
  readonly commandId: CommandId;
  /** Trusted tier assigned after authentication/role mapping. */
  readonly priorityTier: PriorityTier;
  readonly resources: readonly ResourceName[];
  /** Whether a later, higher-priority command may request cancellation. */
  readonly preemptible: boolean;
}

export interface ResourceLease {
  readonly commandId: CommandId;
  readonly priorityTier: PriorityTier;
  readonly resources: readonly ResourceName[];
  readonly preemptible: boolean;
  /** Aborted when cancellation/preemption is requested; not proof of drain. */
  readonly signal: AbortSignal;
  /** True only after the holder has actually settled and released the lease. */
  readonly released: boolean;
  release(): void;
}

export type ArbitrationResult =
  | { readonly status: "granted"; readonly lease: ResourceLease }
  | {
      readonly status: "rejected";
      readonly code: "RESOURCE_LOCKED" | "COMMAND_ID_CONFLICT";
      readonly reason: string;
      readonly holderCommandId?: CommandId;
    }
  | {
      readonly status: "aborted";
      readonly reason: CancellationReason;
    };

export interface ArbitrationSnapshot {
  readonly commandId: CommandId;
  readonly priorityTier: PriorityTier;
  readonly resources: readonly ResourceName[];
  readonly preemptible: boolean;
  readonly cancellationRequested: boolean;
}

interface ActiveLeaseRecord {
  readonly fingerprint: string;
  readonly request: ArbitrationRequest;
  readonly controller: AbortController;
  readonly lease: ResourceLeaseImpl;
  readonly drained: Promise<void>;
  readonly resolveDrained: () => void;
  released: boolean;
}

interface PendingAcquireRecord {
  readonly fingerprint: string;
  readonly controller: AbortController;
  readonly promise: Promise<ArbitrationResult>;
  readonly disposeExternalSignal: () => void;
}

/**
 * Atomic exclusive-resource arbitrator with a physical-drain barrier.
 *
 * Smaller priority ranks win. Preemption aborts the old lease signal but keeps
 * every resource assigned to that holder until it explicitly releases. The
 * incoming acquisition waits for that drain, so old and new actuator handlers
 * cannot overlap merely because cancellation was requested.
 */
export class Arbitrator {
  readonly #active = new Map<CommandId, ActiveLeaseRecord>();
  readonly #pending = new Map<CommandId, PendingAcquireRecord>();
  readonly #resourceHolders = new Map<ResourceName, CommandId>();

  acquire(input: ArbitrationRequest, signal?: AbortSignal): Promise<ArbitrationResult> {
    const request = normalizeRequest(input);
    const fingerprint = requestFingerprint(request);
    const active = this.#active.get(request.commandId);
    if (active !== undefined) {
      return Promise.resolve(
        active.fingerprint === fingerprint
          ? { status: "granted", lease: active.lease }
          : commandIdConflict(request.commandId),
      );
    }
    const pending = this.#pending.get(request.commandId);
    if (pending !== undefined) {
      return pending.fingerprint === fingerprint
        ? pending.promise
        : Promise.resolve(commandIdConflict(request.commandId));
    }

    const controller = new AbortController();
    const disposeExternalSignal = linkAbortSignal(signal, controller);
    const promise = this.#acquireWhenDrained(request, fingerprint, controller.signal)
      .finally(() => {
        const current = this.#pending.get(request.commandId);
        if (current?.promise === promise) {
          this.#pending.delete(request.commandId);
        }
        disposeExternalSignal();
      });
    this.#pending.set(request.commandId, {
      fingerprint,
      controller,
      promise,
      disposeExternalSignal,
    });
    return promise;
  }

  /** Requests cancellation. Resources remain held until ResourceLease.release(). */
  cancel(commandId: CommandId, reason?: CancellationReason): boolean {
    const active = this.#active.get(commandId);
    if (active !== undefined) {
      this.#requestCancellation(
        active,
        reason ?? { code: "CANCELLED", message: `Command '${commandId}' was cancelled` },
      );
      return true;
    }
    const pending = this.#pending.get(commandId);
    if (pending !== undefined) {
      if (!pending.controller.signal.aborted) {
        pending.controller.abort(
          reason ?? { code: "CANCELLED", message: `Command '${commandId}' was cancelled` },
        );
      }
      return true;
    }
    return false;
  }

  /** Requests cancellation for all work; it does not forge drain completion. */
  cancelAll(reason?: CancellationReason): number {
    const ids = new Set([...this.#active.keys(), ...this.#pending.keys()]);
    for (const commandId of ids) {
      this.cancel(
        commandId,
        reason ?? {
          code: "CANCELLED",
          message: "All active and pending resource leases were cancelled",
        },
      );
    }
    return ids.size;
  }

  holder(resource: ResourceName): CommandId | undefined {
    return this.#resourceHolders.get(resource);
  }

  get activeCount(): number {
    return this.#active.size;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  snapshot(): ArbitrationSnapshot[] {
    return [...this.#active.values()]
      .map(({ request, controller }) => ({
        commandId: request.commandId,
        priorityTier: request.priorityTier,
        resources: [...request.resources],
        preemptible: request.preemptible,
        cancellationRequested: controller.signal.aborted,
      }))
      .sort((left, right) => left.commandId.localeCompare(right.commandId));
  }

  async #acquireWhenDrained(
    request: ArbitrationRequest,
    fingerprint: string,
    signal: AbortSignal,
  ): Promise<ArbitrationResult> {
    while (true) {
      if (signal.aborted) {
        return { status: "aborted", reason: cancellationReason(signal.reason) };
      }

      const conflicting = this.#conflictingHolders(request.resources);
      if (conflicting.size === 0) {
        return { status: "granted", lease: this.#grant(request, fingerprint) };
      }

      for (const holder of conflicting.values()) {
        if (
          !holder.request.preemptible ||
          priorityRank(request.priorityTier) >= priorityRank(holder.request.priorityTier)
        ) {
          return {
            status: "rejected",
            code: "RESOURCE_LOCKED",
            reason: holder.request.preemptible
              ? `Resources are held by command '${holder.request.commandId}' at equal or higher priority`
              : `Resources are held by non-preemptible command '${holder.request.commandId}'`,
            holderCommandId: holder.request.commandId,
          };
        }
      }

      for (const holder of conflicting.values()) {
        this.#requestCancellation(holder, {
          code: "PREEMPTED",
          message: `Preempted by higher-priority command '${request.commandId}'`,
          byCommandId: request.commandId,
        });
      }

      const drained = await waitForDrainOrAbort(
        [...conflicting.values()].map(({ drained: barrier }) => barrier),
        signal,
      );
      if (!drained) {
        return { status: "aborted", reason: cancellationReason(signal.reason) };
      }
      // Another waiter may have won the resources. Re-evaluate atomically.
    }
  }

  #conflictingHolders(resources: readonly ResourceName[]): Map<CommandId, ActiveLeaseRecord> {
    const conflicting = new Map<CommandId, ActiveLeaseRecord>();
    for (const resource of resources) {
      const holderId = this.#resourceHolders.get(resource);
      if (holderId === undefined) continue;
      const holder = this.#active.get(holderId);
      if (holder !== undefined) conflicting.set(holderId, holder);
    }
    return conflicting;
  }

  #grant(request: ArbitrationRequest, fingerprint: string): ResourceLease {
    const controller = new AbortController();
    let resolveDrained!: () => void;
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });
    let record!: ActiveLeaseRecord;
    const lease = new ResourceLeaseImpl(
      request,
      controller.signal,
      () => this.#releaseRecord(record),
      () => record.released,
    );
    record = {
      fingerprint,
      request,
      controller,
      lease,
      drained,
      resolveDrained,
      released: false,
    };
    this.#active.set(request.commandId, record);
    for (const resource of request.resources) {
      this.#resourceHolders.set(resource, request.commandId);
    }
    return lease;
  }

  #requestCancellation(record: ActiveLeaseRecord, reason: CancellationReason): void {
    if (!record.released && !record.controller.signal.aborted) {
      record.controller.abort({ ...reason });
    }
  }

  #releaseRecord(record: ActiveLeaseRecord): void {
    if (record.released) return;
    record.released = true;
    this.#active.delete(record.request.commandId);
    for (const resource of record.request.resources) {
      if (this.#resourceHolders.get(resource) === record.request.commandId) {
        this.#resourceHolders.delete(resource);
      }
    }
    record.resolveDrained();
  }
}

class ResourceLeaseImpl implements ResourceLease {
  readonly commandId: CommandId;
  readonly priorityTier: PriorityTier;
  readonly resources: readonly ResourceName[];
  readonly preemptible: boolean;
  readonly signal: AbortSignal;
  readonly #release: () => void;
  readonly #isReleased: () => boolean;

  constructor(
    request: ArbitrationRequest,
    signal: AbortSignal,
    release: () => void,
    isReleased: () => boolean,
  ) {
    this.commandId = request.commandId;
    this.priorityTier = request.priorityTier;
    this.resources = Object.freeze([...request.resources]);
    this.preemptible = request.preemptible;
    this.signal = signal;
    this.#release = release;
    this.#isReleased = isReleased;
  }

  get released(): boolean {
    return this.#isReleased();
  }

  release(): void {
    this.#release();
  }
}

function normalizeRequest(input: ArbitrationRequest): ArbitrationRequest {
  priorityRank(input.priorityTier);
  const resources = [...new Set(input.resources)].sort();
  for (const resource of resources) {
    if (resource.length === 0) throw new RangeError("resource names cannot be empty");
  }
  return {
    commandId: input.commandId,
    priorityTier: input.priorityTier,
    resources,
    preemptible: input.preemptible,
  };
}

function requestFingerprint(request: ArbitrationRequest): string {
  return JSON.stringify({
    priorityTier: request.priorityTier,
    resources: request.resources,
    preemptible: request.preemptible,
  });
}

function commandIdConflict(commandId: CommandId): ArbitrationResult {
  return {
    status: "rejected",
    code: "COMMAND_ID_CONFLICT",
    reason: `Command '${commandId}' is already active or pending with different arbitration parameters`,
  };
}

function linkAbortSignal(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (source === undefined) return () => undefined;
  const forward = (): void => {
    if (!target.signal.aborted) target.abort(cancellationReason(source.reason));
  };
  if (source.aborted) {
    forward();
    return () => undefined;
  }
  source.addEventListener("abort", forward, { once: true });
  return () => source.removeEventListener("abort", forward);
}

async function waitForDrainOrAbort(
  barriers: readonly Promise<void>[],
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let removeAbortListener = (): void => undefined;
  const aborted = new Promise<false>((resolve) => {
    const onAbort = (): void => resolve(false);
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.all(barriers).then(() => true as const), aborted]);
  } finally {
    removeAbortListener();
  }
}

function cancellationReason(reason: unknown): CancellationReason {
  if (reason !== null && typeof reason === "object") {
    const candidate = reason as Partial<CancellationReason>;
    if (
      (candidate.code === "CANCELLED" ||
        candidate.code === "PREEMPTED" ||
        candidate.code === "TIMEOUT") &&
      typeof candidate.message === "string"
    ) {
      return {
        code: candidate.code,
        message: candidate.message,
        ...(candidate.byCommandId === undefined
          ? {}
          : { byCommandId: candidate.byCommandId }),
      };
    }
  }
  return {
    code: "CANCELLED",
    message: reason instanceof Error ? reason.message : String(reason ?? "Command was cancelled"),
  };
}
