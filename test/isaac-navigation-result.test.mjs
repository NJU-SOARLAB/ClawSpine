import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyNavigationPose } from "../scripts/validation/verify_navigation_result.mjs";

function fixture({ x = 0.635, y = 0, initialYaw = 0, turn = 30, expectedX = 0.5, expectedY = 0 } = {}) {
  const initialPose = { frameId: "odom", position: { x: 2, y: -3 }, yawRad: initialYaw };
  const finalPose = {
    frameId: "odom",
    position: {
      x: initialPose.position.x + Math.cos(initialYaw) * x - Math.sin(initialYaw) * y,
      y: initialPose.position.y + Math.sin(initialYaw) * x + Math.cos(initialYaw) * y,
    },
    yawRad: initialYaw + turn * Math.PI / 180,
  };
  return {
    initialPose, finalPose,
    canonicalPose: { frame: "world", x: finalPose.position.x, y: finalPose.position.y, yaw: finalPose.yawRad },
    expected: { x: expectedX, y: expectedY, turn },
  };
}

test("plausible historical 0.635m movement toward a 0.5m target keeps the 0.25m margin", () => {
  const result = verifyNavigationPose(fixture());
  assert.ok(Math.abs(result.endpointErrorM - 0.135) < 1e-9);
  assert.ok(Math.abs(result.bodyDisplacementM.x - 0.635) < 1e-9);
  assert.equal(result.positionToleranceM, 0.25);
  assert.equal(result.yawToleranceRad, 0.2);
  assert.equal(result.canonicalPositionErrorM, 0);
});

test("body-relative targets are rotated by the initial heading, not the final heading", () => {
  const result = verifyNavigationPose(fixture({ x: 0.4, y: 0.2, initialYaw: Math.PI / 2, expectedX: 0.4, expectedY: 0.2 }));
  assert.ok(result.endpointErrorM < 1e-9);
  assert.ok(Math.abs(result.bodyDisplacementM.y - 0.2) < 1e-9);
});

test("backwards and sideways motion cannot pass by matching displacement magnitude", () => {
  for (const [x, y] of [[-0.5, 0], [0, 0.5], [0, -0.5]]) {
    assert.throws(() => verifyNavigationPose(fixture({ x, y })), /requested-direction progress/u);
  }
  assert.throws(() => verifyNavigationPose(fixture({ x: 0, y: 0.1, expectedX: 0.1 })), /requested-direction progress/u);
});

test("large and combined-axis endpoint errors are rejected despite forward progress", () => {
  for (const [x, y] of [[3, 0], [0.751, 0], [0.7, 0.2]]) {
    assert.throws(() => verifyNavigationPose(fixture({ x, y })), /body-relative endpoint error/u);
  }
  assert.doesNotThrow(() => verifyNavigationPose(fixture({ x: 0.75 })));
});

test("signed lateral or backwards requests use their own requested direction", () => {
  assert.doesNotThrow(() => verifyNavigationPose(fixture({ x: 0, y: -0.4, expectedX: 0, expectedY: -0.5 })));
  assert.doesNotThrow(() => verifyNavigationPose(fixture({ x: -0.4, expectedX: -0.5 })));
});

test("turn-only runs allow small settling translation but reject large drift", () => {
  assert.doesNotThrow(() => verifyNavigationPose(fixture({ x: 0.03, y: -0.02, expectedX: 0 })));
  assert.throws(() => verifyNavigationPose(fixture({ x: 0.3, expectedX: 0 })), /body-relative endpoint error/u);
});

test("canonical finalPose must contain finite coordinates and a comparable frame", () => {
  for (const field of ["x", "y", "yaw"]) {
    for (const value of [undefined, NaN, Infinity, "0"]) {
      const input = fixture();
      input.canonicalPose[field] = value;
      assert.throws(() => verifyNavigationPose(input), /finite x, y and yaw/u);
    }
  }
  const missing = fixture();
  delete missing.canonicalPose;
  assert.throws(() => verifyNavigationPose(missing), /finite x, y and yaw/u);
  const wrongFrame = fixture();
  wrongFrame.canonicalPose.frame = "base_link";
  assert.throws(() => verifyNavigationPose(wrongFrame), /frame is not comparable/u);
});

test("terminal pose must agree with the independently sampled odometry", () => {
  const positionMismatch = fixture();
  positionMismatch.canonicalPose.x += 1;
  assert.throws(() => verifyNavigationPose(positionMismatch), /finalPose position differs/u);
  const yawMismatch = fixture();
  yawMismatch.canonicalPose.yaw += 1;
  assert.throws(() => verifyNavigationPose(yawMismatch), /finalPose yaw differs/u);
  const settling = fixture();
  settling.canonicalPose.x -= 0.1;
  settling.canonicalPose.yaw -= 0.1;
  assert.doesNotThrow(() => verifyNavigationPose(settling));
});

test("yaw comparisons normalize wraparound and preserve the requested-turn tolerance", () => {
  const wrapped = fixture({ initialYaw: Math.PI - 0.1 });
  wrapped.finalPose.yawRad -= 2 * Math.PI;
  assert.doesNotThrow(() => verifyNavigationPose(wrapped));
  const wrongYaw = fixture();
  wrongYaw.finalPose.yawRad += 0.21;
  assert.throws(() => verifyNavigationPose(wrongYaw), /odom yaw error/u);
});

test("invalid independent odometry or a changed reference frame cannot pass", () => {
  const malformed = fixture();
  malformed.finalPose.position.x = NaN;
  assert.throws(() => verifyNavigationPose(malformed), /final odometry pose is missing/u);
  const changed = fixture();
  changed.finalPose.frameId = "map";
  assert.throws(() => verifyNavigationPose(changed), /odometry frame changed/u);
});
