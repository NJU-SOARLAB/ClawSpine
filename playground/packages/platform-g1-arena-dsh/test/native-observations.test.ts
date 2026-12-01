import { expect, it } from "vitest";
import { DEFAULT_NATIVE_ROBOT_SETTINGS, mergeNativeRobotSettings } from "@clawspine/dsh-runtime/native";
import { permittedNativeObservation, permittedNativeReceipt } from "../src/native-observations.js";

const source = { robotId: "g1", joints: { arm: 1 }, pose: { x: 2 }, kinematics: { worldPose: 3 }, robotModel: { bodyNames: ["arm"] },
  objects: { hidden_box: { x: 99 } }, scene: { hidden_catalog: true },
  contacts: { box_to_bin: { force: 8 } }, robotContacts: { robotContacts: [{ body: "arm", forceWorldN: [1, 2, 3] }], available: true },
  execution: { state: "stopped", measurements: { navigation: { finalPose: { x: 2 } }, wholeBody: { finalJoints: { arm: 1 } }, controllerQuiescent: true } } };

it("sensor-only mode includes actual robot contacts without static object/contact oracle data", () => {
  const value = permittedNativeObservation(source, structuredClone(DEFAULT_NATIVE_ROBOT_SETTINGS));
  expect(value).toMatchObject({ contacts: { robotContacts: [{ body: "arm", forceWorldN: [1, 2, 3] }] }, joints: { arm: 1 }, pose: { x: 2 } });
  expect(JSON.stringify(value)).not.toContain("hidden_"); expect(JSON.stringify(value)).not.toContain("box_to_bin");
});
it("disabled measurements disappear from nested execution evidence without changing the source", () => {
  const settings = mergeNativeRobotSettings(DEFAULT_NATIVE_ROBOT_SETTINGS, { observations: { joints: false, odometry: false, contacts: false } });
  const value = permittedNativeObservation(source, settings);
  expect(value.joints).toBeUndefined(); expect(value.pose).toBeUndefined(); expect(value.kinematics).toBeUndefined(); expect(value.robotModel).toBeUndefined();
  expect(value.contacts).toBeUndefined(); expect(value.execution).toEqual({ state: "stopped", measurements: { controllerQuiescent: true } });
  expect(permittedNativeReceipt(source.execution, settings).measurements).toEqual({ controllerQuiescent: true });
  expect(source.execution.measurements.navigation.finalPose.x).toBe(2);
});
it("explicit privileged mode exposes all scene/sensor channels and original measured contact matrices", () => {
  const settings = mergeNativeRobotSettings(DEFAULT_NATIVE_ROBOT_SETTINGS, { privilegedInfo: true, observations: { joints: false, odometry: false, contacts: false } });
  expect(permittedNativeObservation(source, settings)).toMatchObject({ objects: source.objects, contacts: source.contacts, joints: source.joints,
    pose: source.pose, kinematics: source.kinematics, robotModel: source.robotModel });
});
