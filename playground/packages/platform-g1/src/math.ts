import type { Quaternion } from "./ros-port.js";

export function normalizeAngle(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

export function quaternionToYaw(quaternion: Quaternion): number {
  const { x, y, z, w } = quaternion;
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
}

export function quaternionToRpy(quaternion: Quaternion): readonly [number, number, number] {
  const { x, y, z, w } = quaternion;
  const roll = Math.atan2(
    2 * (w * x + y * z),
    1 - 2 * (x * x + y * y),
  );
  const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x))));
  return [roll, pitch, quaternionToYaw(quaternion)];
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}
