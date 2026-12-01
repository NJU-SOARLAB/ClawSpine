import type { JsonObject } from "@clawspine/core";
import type { NativeRobotSettings } from "@clawspine/dsh-runtime/native";

/** Model/public telemetry projection only; internal measured control state is never truncated. */
export function permittedNativeObservation(value: unknown, settings: NativeRobotSettings): JsonObject {
  const source = value as Record<string, unknown>, result: Record<string, unknown> = {};
  const keys = ["robotId", "sequence", "capturedAtMs", "clock", "simTimeS", "execution", "streams", "controlSource"];
  const enabled = (channel: keyof NativeRobotSettings["observations"]) => nativeObservationEnabled(settings, channel);
  if (enabled("joints")) keys.push("joints", "bodyPosture", "robotModel");
  if (enabled("odometry")) keys.push("pose", "baseLinearVelocity", "baseAngularVelocity");
  // Published kinematics/link transforms are world-framed. They cannot be exposed
  // when the user deselects world pose without deriving another observation ABI.
  if (enabled("joints") && enabled("odometry")) keys.push("kinematics", "robotLinks");
  if (enabled("contacts")) keys.push("contacts");
  if (settings.privilegedInfo) keys.push("objects", "sceneJoints", "scene");
  for (const key of keys) if (source?.[key] !== undefined) result[key] = structuredClone(source[key]);
  if (!settings.privilegedInfo && enabled("contacts")) result.contacts = structuredClone(source?.robotContacts ?? {
    available: false, robotContacts: [], reason: "Robot-only contact projection unavailable in this simulator version",
  });
  if (result.execution && typeof result.execution === "object") result.execution = permittedNativeReceipt(result.execution as JsonObject, settings);
  return JSON.parse(JSON.stringify(result)) as JsonObject;
}

export function nativeObservationEnabled(settings: NativeRobotSettings, channel: keyof NativeRobotSettings["observations"]): boolean {
  return settings.privilegedInfo || settings.observations[channel];
}

/** Drain/result evidence is subject to the same sensor choices as reads. */
export function permittedNativeReceipt(value: JsonObject, settings: NativeRobotSettings): JsonObject {
  const result = structuredClone(value);
  if (result.measurements && typeof result.measurements === "object" && !Array.isArray(result.measurements)) {
    const measurements = result.measurements;
    if (!nativeObservationEnabled(settings, "joints")) { delete measurements.wholeBody; delete measurements.upperJointSpeedRadps; }
    if (!nativeObservationEnabled(settings, "odometry")) { delete measurements.navigation; delete measurements.linearSpeedMps; delete measurements.angularSpeedRadps; }
  }
  return result;
}
