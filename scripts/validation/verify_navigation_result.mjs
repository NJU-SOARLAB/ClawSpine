#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connectDshWeb } from "../dsh/web-auth.mjs";

// This is an acceptance measurement budget, not a controller/safety setting.
// Retain the former 0.25 m displacement margin, but apply it to the requested
// endpoint vector so moving backwards, sideways or far past it cannot pass.
export const POSITION_TOLERANCE_M = 0.25;
export const YAW_TOLERANCE_RAD = 0.2;

export function verifyNavigationPose({ initialPose, finalPose, canonicalPose, expected }) {
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(Number.isFinite(value), `goal ${key} must be finite`);
  }
  for (const [label, pose] of [["initial", initialPose], ["final", finalPose]]) {
    assert.ok(pose && Number.isFinite(pose.position?.x) && Number.isFinite(pose.position?.y),
      `${label} odometry pose is missing`);
    assert.ok(Number.isFinite(pose.yawRad), `${label} odometry yaw is missing`);
    assert.ok(typeof pose.frameId === "string" && pose.frameId.length > 0,
      `${label} odometry frame is missing`);
  }
  assert.equal(initialPose.frameId, finalPose.frameId, "odometry frame changed during navigation");
  assert.ok(canonicalPose && [canonicalPose.x, canonicalPose.y, canonicalPose.yaw].every(Number.isFinite),
    "canonical finalPose must contain finite x, y and yaw");
  // G1SensorStore.pose() currently calls the raw /odin1/odometry coordinates
  // "world" without transforming them. Accept this explicit legacy label only;
  // other frames need a real transform before they can be compared.
  assert.ok(canonicalPose.frame === finalPose.frameId
    || (canonicalPose.frame === "world" && finalPose.frameId === "odom"),
  "canonical finalPose frame is not comparable to odometry");

  const dx = finalPose.position.x - initialPose.position.x;
  const dy = finalPose.position.y - initialPose.position.y;
  const cosine = Math.cos(initialPose.yawRad);
  const sine = Math.sin(initialPose.yawRad);
  const bodyDisplacementM = { x: cosine * dx + sine * dy, y: -sine * dx + cosine * dy };
  const bodyEndpointErrorM = {
    x: bodyDisplacementM.x - expected.x,
    y: bodyDisplacementM.y - expected.y,
  };
  const endpointErrorM = Math.hypot(bodyEndpointErrorM.x, bodyEndpointErrorM.y);
  const displacementM = Math.hypot(dx, dy);
  const requestedDistanceM = Math.hypot(expected.x, expected.y);
  const minimumDisplacementM = requestedDistanceM > 1e-9
    ? Math.max(0.10, requestedDistanceM - POSITION_TOLERANCE_M)
    : 0;
  const requestedDirectionProgressM = requestedDistanceM > 1e-9
    ? (bodyDisplacementM.x * expected.x + bodyDisplacementM.y * expected.y) / requestedDistanceM
    : 0;
  if (requestedDistanceM > 1e-9) {
    assert.ok(displacementM + 1e-9 >= minimumDisplacementM,
      `odom displacement ${displacementM.toFixed(3)}m is below ${minimumDisplacementM.toFixed(3)}m`);
    assert.ok(requestedDirectionProgressM + 1e-9 >= minimumDisplacementM,
      `odom requested-direction progress ${requestedDirectionProgressM.toFixed(3)}m is below ${minimumDisplacementM.toFixed(3)}m`);
  }
  assert.ok(endpointErrorM <= POSITION_TOLERANCE_M + 1e-9,
    `odom body-relative endpoint error ${endpointErrorM.toFixed(3)}m exceeds ${POSITION_TOLERANCE_M}m`);

  const yawDeltaRad = normalizeAngle(finalPose.yawRad - initialPose.yawRad);
  const expectedYawRad = expected.turn * Math.PI / 180;
  const yawErrorRad = Math.abs(normalizeAngle(yawDeltaRad - expectedYawRad));
  if (Math.abs(expected.turn) > 1e-9) {
    assert.ok(yawErrorRad <= YAW_TOLERANCE_RAD,
      `odom yaw error ${yawErrorRad.toFixed(3)}rad exceeds ${YAW_TOLERANCE_RAD}rad`);
  }
  // The terminal read_pose and this independent post-terminal sample occur at
  // different instants. Use the same generous position/yaw measurement budgets
  // to allow settling while rejecting a fabricated or stale terminal pose.
  const canonicalPositionErrorM = Math.hypot(
    canonicalPose.x - finalPose.position.x, canonicalPose.y - finalPose.position.y,
  );
  const canonicalYawErrorRad = Math.abs(normalizeAngle(canonicalPose.yaw - finalPose.yawRad));
  assert.ok(canonicalPositionErrorM <= POSITION_TOLERANCE_M + 1e-9,
    `canonical finalPose position differs from odometry by ${canonicalPositionErrorM.toFixed(3)}m`);
  assert.ok(canonicalYawErrorRad <= YAW_TOLERANCE_RAD,
    `canonical finalPose yaw differs from odometry by ${canonicalYawErrorRad.toFixed(3)}rad`);

  return {
    displacementM, minimumDisplacementM, requestedDistanceM, requestedDirectionProgressM,
    bodyDisplacementM, bodyEndpointErrorM, endpointErrorM,
    positionToleranceM: POSITION_TOLERANCE_M,
    yawDeltaRad, expectedYawRad, yawErrorRad, yawToleranceRad: YAW_TOLERANCE_RAD,
    canonicalPositionErrorM, canonicalYawErrorRad,
  };
}

async function main() {
  const options = new Map();
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = process.argv[index];
    const value = process.argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) throw new Error(`invalid option '${key}'`);
    options.set(key.slice(2), value);
  }
  const required = (key) => {
    const value = options.get(key);
    if (value === undefined) throw new Error(`--${key} is required`);
    return value;
  };
  const readJson = (key) => JSON.parse(readFileSync(resolve(required(key)), "utf8"));
  const expected = {
    x: Number(required("goal-x")),
    y: Number(required("goal-y")),
    turn: Number(required("goal-turn")),
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(Number.isFinite(value), `goal ${key} must be finite`);
  }

  const validation = readJson("validation");
  const topics = readJson("topics");
  const odomEnd = readJson("odom-end");
  const webUrl = new URL(required("web-url"));
  assert.equal(webUrl.hostname, "127.0.0.1", "validation Web must remain loopback-only");
  assert.equal(validation.protocol, "clawspine.navigation-validation.result.v1");
  assert.equal(validation.ok, true, validation.error ?? validation.navigation?.reason ?? "validation failed");
  assert.equal(validation.status, "arrived");
  assert.equal(validation.robotId, "g1-unit-01");
  const expectedOperatorSessionId = `clawspine:${createHash("sha256")
    .update(String(Buffer.byteLength("g1-unit-01", "utf8")))
    .update(":")
    .update("g1-unit-01", "utf8")
    .update("validation-operator", "utf8")
    .digest("base64url")}`;
  assert.equal(validation.operator?.sessionId, expectedOperatorSessionId);
  assert.equal(validation.operator?.pluginId, "validation-operator");
  assert.match(validation.request?.commandId ?? "", /^validation-command:/);
  assert.match(validation.request?.runId ?? "", /^validation-navigation:/);
  assert.equal(validation.request?.x, expected.x);
  assert.equal(validation.request?.y, expected.y);
  assert.equal(validation.request?.turn, expected.turn);
  assert.equal(validation.navigation?.eventType, "navigation.completed");
  assert.equal(validation.navigation?.executionStatus, "succeeded");
  assert.equal(validation.navigation?.canonical?.status, "arrived");
  assert.equal(
    validation.navigation?.canonical?.runId,
    validation.request?.runId,
    "navigation terminal runId does not correlate to the validation request",
  );

  assert.equal(validation.telemetry?.synchronized, true, "result telemetry is not synchronized");
  assert.equal(validation.telemetry?.state?.safety?.state, "ACTIVE", "Safety is not ACTIVE");
  assert.deepEqual(validation.telemetry?.state?.resourceLocks, [], "resource locks remain after terminal");
  assert.deepEqual(
    validation.telemetry?.state?.activeInvocations,
    [],
    "active invocations remain after terminal",
  );
  const requiredTopics = [
    "/g1/joint_states",
    "/g1/imu",
    "/g1/battery",
    "/odin1/image_undistort/image_raw",
    "/odin1/depth_img_competetion/image_raw",
    "/odin1/image_undistort/camera_info",
    "/odin1/odometry",
  ];
  const topicHealth = validation.telemetry?.state?.topicHealth;
  assert.ok(Array.isArray(topicHealth), "telemetry topicHealth must be an array");
  assert.deepEqual(
    new Set(topicHealth.map(({ name }) => name)),
    new Set(requiredTopics),
    "telemetry must contain exactly the seven production G1 sensor topics",
  );
  for (const topic of topicHealth) {
    assert.equal(topic.status, "healthy", `topic ${topic.name} is not healthy`);
  }

  const initialPose = topics.topics?.["/odin1/odometry"]?.pose;
  const finalPose = odomEnd.pose;
  const poseMetrics = verifyNavigationPose({
    initialPose, finalPose, canonicalPose: validation.navigation.canonical.finalPose, expected,
  });

  const media = {};
  const authenticatedWeb = await connectDshWeb(webUrl);
  await authenticatedWeb.response.arrayBuffer();
  for (const kind of ["rgb", "depth"]) {
    const relative = validation.mediaUrls?.[kind];
    assert.match(
      relative ?? "",
      /^\/clawspine\/media\/[A-Za-z0-9_-]{43}$/,
      `${kind} media URL is missing or is not an opaque host capability`,
    );
    const url = new URL(relative, webUrl);
    assert.equal(url.origin, webUrl.origin, `${kind} media escaped the DSH Web origin`);
    const response = await authenticatedWeb.fetch(url, { signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200, `${kind} media returned HTTP ${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    assert.equal(contentType, "image/png", `${kind} media content type is '${contentType}'`);
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const body = new Uint8Array(await response.arrayBuffer());
    const pngMagic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    assert.ok(body.length > pngMagic.length, `${kind} media body is empty`);
    assert.deepEqual([...body.slice(0, pngMagic.length)], pngMagic, `${kind} body is not PNG`);
    media[kind] = { url: relative, contentType, bytes: body.length };
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    runId: validation.request.runId,
    ...poseMetrics,
    media,
    safetyState: validation.telemetry.state.safety.state,
    resourceLocks: validation.telemetry.state.resourceLocks.length,
  }, null, 2)}\n`);
}

function normalizeAngle(value) {
  let normalized = value;
  while (normalized > Math.PI) normalized -= 2 * Math.PI;
  while (normalized < -Math.PI) normalized += 2 * Math.PI;
  return normalized;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
