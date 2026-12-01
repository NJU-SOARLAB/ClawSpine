import type { ArenaCaptureClock, ArenaDescriptionClock } from "./backend-port.js";

/** Linux Node hrtime and the local Python producer use CLOCK_MONOTONIC. */
export const monotonicNowMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const identity = (value: unknown): value is Record<string, unknown> & { kind: "linux-monotonic"; clockId: string } => record(value)
  && value.kind === "linux-monotonic" && typeof value.clockId === "string"
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value.clockId);

/** No guessed wall-time tolerance or OS boot-ID equality (containers can virtualize it). */
export function validateDescriptionClock(value: unknown, requestedAt: number, receivedAt: number,
  previousClockId?: string): ArenaDescriptionClock {
  if (!identity(value) || !record(value) || !integer(value.nowMonotonicMs)
    || !integer(requestedAt) || !integer(receivedAt) || receivedAt < requestedAt
    || value.nowMonotonicMs < requestedAt || value.nowMonotonicMs > receivedAt) {
    throw new Error("ARENA_CLOCK_CALIBRATION_INVALID");
  }
  if (previousClockId !== undefined && value.clockId !== previousClockId) throw new Error("ARENA_CLOCK_EPOCH_CHANGED");
  return { kind: value.kind, clockId: value.clockId, nowMonotonicMs: value.nowMonotonicMs };
}

export function validateCaptureClock(value: unknown, expectedClockId: string): ArenaCaptureClock {
  if (!identity(value) || !record(value) || !integer(value.capturedMonotonicMs)) throw new Error("ARENA_CAPTURE_CLOCK_INVALID");
  if (value.clockId !== expectedClockId) throw new Error("ARENA_CAPTURE_CLOCK_EPOCH_MISMATCH");
  return { kind: value.kind, clockId: value.clockId, capturedMonotonicMs: value.capturedMonotonicMs };
}

export function monotonicCaptureAgeMs(value: unknown, now = monotonicNowMs()): number | undefined {
  if (!identity(value) || !record(value) || !integer(value.capturedMonotonicMs) || !integer(now)
    || value.capturedMonotonicMs > now) return undefined;
  return now - value.capturedMonotonicMs;
}
