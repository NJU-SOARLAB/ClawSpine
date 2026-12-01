import { expect, it } from "vitest";
import { assertManipulationProxyArguments, assertUnifiedManipulationProxyArguments, unifiedManipulationProxyParameters,
  assertWholeBodyProxyArguments, wholeBodyProxyParameters } from "../src/tools.js";
it("generic manipulation accepts intents without changing legacy typed-goal validation", () => {
  const args = { intent: "Put away the groceries", objectId: "observed-fridge" };
  expect(() => assertUnifiedManipulationProxyArguments(args)).not.toThrow();
  expect(() => assertManipulationProxyArguments(args)).toThrow();
  expect(unifiedManipulationProxyParameters.required).toEqual(["intent"]);
  for (const patch of [{ goal: {} }, { taskId: "oracle" }, { identity: {} }, { policy: {} }, { joints: [] }, { intent: "" }]) {
    expect(() => assertUnifiedManipulationProxyArguments({ ...args, ...patch })).toThrow();
  }
});
it("whole-body proxy carries user intention, not model-external low-level commands or authority", () => {
  expect(wholeBodyProxyParameters.required).toEqual(["intent"]);
  expect(() => assertWholeBodyProxyArguments({ intent: "Wave while taking a small step", context: "Closed simulation" })).not.toThrow();
  for (const patch of [{ joints: {} }, { upperJointPositions: {} }, { velocity: {} }, { identity: {} }, { goal: {} }, { intent: "" }, { context: [] }]) {
    expect(() => assertWholeBodyProxyArguments({ intent: "Wave", ...patch })).toThrow();
  }
});
