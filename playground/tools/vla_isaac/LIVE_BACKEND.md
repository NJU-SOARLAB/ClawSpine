# Persistent Arena backend

`docker/serve_arena.py` is the real, container-only simulator side of the native
DSH integration. This document describes the implementation, not an acceptance
claim. The scored suite and delivery report record the actual run results.

## Physical boundary

The pinned Galileo scene contains a brown box on a shelf and a blue sorting bin
on an adjacent table. GR00T N1.6's matching G1 locomomanipulation checkpoint
consumes the actual head-camera RGB image and measured robot state. Its native
50-dimensional mapped chunks are consumed unchanged by Arena's
`g1_wbc_joint` action term and `homie_v2` whole-body controller. All 43 measured
joint names, including the Dex3 hands, remain visible to the platform.

The checkpoint supports one mobile box-transfer task family. Slightly perturbed
scene trials do not establish ten different manipulation skills, arbitrary
object grasping, dexterous finger control, or real-hardware safety. The native
checkpoint's hand postures are fixed; box carrying is bimanual contact handling.

CPU PhysX advances physics at 0.005 seconds and native control at 0.02 seconds.
GPU rendering supplies the head and third-person scene cameras; the separately
owned GPU policy service performs actual GR00T inference. This is not a claim
that the physics solver runs on the GPU.

Only the measured box and bin have their sleep threshold explicitly overridden
to zero (`--disable-support-sleep`). This preserves real contact reporting after
rest. It is a disclosed measurement profile, not an unchanged upstream default.
Mass, friction, gravity, native policy mapping and acceptance thresholds remain
unchanged. No contact is fabricated or copied forward.

## Admission and lifecycle

The simulator has one process-lifetime `ControllerAuthority` and an SQLite
admission store with unique run, episode and physical-invocation identities.
Admissions are persisted before an action can run. An unacknowledged admission
found after process restart blocks automatic takeover.

The native ClawSpine host acquires chassis, arms and hands before admission.
The admitted goal must exactly match the currently prepared scenario catalog
and the pinned policy provenance. Model tool arguments cannot supply authority,
policy substitutions, resets, poses, predicted action chunks or physical proof.

The HTTP server and 50 ms owner-watchdog thread do not touch USD. The simulator
main thread owns physics, rendering, measurement and action application. A
single dedicated worker owns the native ZMQ policy client. Model inference is
outside the simulator/control lock. Physics is paused while waiting for a
native chunk, as in the upstream synchronous runner; cancellation can begin
hold physics without waiting for a blocked model response. Late responses do
not recover revoked action authority.

An authenticated host heartbeat must arrive within one second. Cancellation,
expired ownership and failed physical/model checks revoke task execution.
Before every native control step, the main thread rechecks ownership and stop
state under the same lock used by Core-release acknowledgement. This is an
execution-ownership check, not a semantic per-actuator Safety Kernel.
Expected budget/cancellation revocation immediately before a policy query is
contained as a stop transition rather than escaping and terminating Kit. No
new query is queued after revocation. Observation-copy or executor-scheduling
failure likewise enters the existing measured-hold path and retains Core
ownership until actual failed drain/release. The original action budget and
failure reason remain in force; post-revocation stop measurements do not grant
additional native policy actions or turn a budget failure into completion.

Successful native-policy completion uses the versioned
`clawspine.native-object-release-then-measured-stop.v1` phase boundary. Both
existing witnesses must first prove bilateral grasp and continuous contact
carry. Before requesting hold, the box must remain fully contained, physically
supported by the bin, clear of both hands and within the existing object-speed
limit for the existing 0.5 continuous simulation seconds. Current body linear,
angular and upper-joint speeds must each be within their existing limits. Every
actual 200 Hz physical sample contributes; recontact, lost support/containment,
object motion or missing intervals reset object-release continuity.

This is permission to **request stop**, not a completed task. After the existing
measured hold is requested, the unchanged full release/whole-body-stop witness
must remain satisfied for 0.5 continuous simulation seconds, followed by Core
resource release. GR00T has no explicit end-of-sequence signal: requiring it to
have already stopped its body continuously before issuing stop can prolong an
otherwise released task to its original budget. Conversely, a fleeting clear
hand or a still-moving 0.841 rad/s arm cannot satisfy the new request boundary.
Cancellation, ownership expiry and budgets remain dominant. No thresholds,
model, native-action budget, scripted finger opening, pose correction, or
post-stop policy resumption change. Actual readiness and the pre-hold witness
are persisted separately; neither replaces final physical acceptance evidence.

Stopping uses measured 43-joint targets, zero navigation, and the last native
pelvis-height/torso command. It does not open fingers or drop an object. A
drain requires independently measured whole-body speeds below the existing
limits for 0.5 simulation seconds and no inference still in flight. Successful
drain additionally requires the unchanged grasp/contact-carry/placement/release
witness. The backend stays `stopping` and continues measuring hold until the
host independently observes Core resource release and acknowledges it.

Failed or cancelled episodes can release ownership after a measured stop, but
receive only a failed receipt. A requested stop, cancelled promise, empty chunk
queue or process exit is never treated as physical stop evidence.

### Capture clocks and freshness

Every new camera frame, synchronized media-index row and robot snapshot carries
`clock: {kind: "linux-monotonic", clockId, capturedMonotonicMs}`. `clockId` is a
UUIDv4 minted once per `LiveState` lifetime, not a task ID or an OS boot ID; it is
unchanged by scenario resets. `/v1/describe` returns the same identity plus a
fresh `nowMonotonicMs` on every call. The host calibrates that response against
its monotonic request/response interval and rejects clock-lifetime changes.
Neither boot-ID equality across container namespaces nor UTC time is assumed.

Stream age uses the **original monotonic capture time**, never fetch time or a
subsequent snapshot's acquisition time. Stale images can still be displayed
with their original metadata; they are unhealthy for execution. Frame HTTP
headers expose `X-Frame-Clock-Kind`, `X-Frame-Clock-Id`, and
`X-Frame-Captured-Monotonic-Ms`; missing, foreign, malformed or future frame
clocks fail closed. The original `capturedAtMs` UTC value remains unmodified,
including backward corrections, for display and diagnostics.

Independent replay requires complete same-lifetime monotonic metadata for new
records and verifies monotonic, frame-sequence and simulation-time progression.
Backward UTC entries are preserved in `utcClockRegressions`, not discarded or
rewritten. Old records without an original monotonic clock retain the old strict
UTC audit: historical batch05's failed camera record is not retroactively fixed.

## Authenticated local API

The HTTP server binds only `127.0.0.1`. Every route requires a bearer capability
loaded from a separate owner-only token file, never from the model request.
Control JSON is capped at 16 KiB and rejects duplicate fields/nonfinite values.
The token is not logged. The Docker launcher proves ownership of its separately
started loopback policy server and verifies the pinned model files.

| Method and path | Meaning |
| --- | --- |
| `GET /v1/describe` | Actual 43 joint names, pinned policy, current executable goal and fixture scenario. Returns 409 during preparation. |
| `GET /v1/observe` | Acquired robot/object poses, joints, stream freshness, episode identity and local simulation time. |
| `GET /v1/frame?kind=rgb` | Actual first-person PNG with acquisition metadata headers. |
| `GET /v1/frame?kind=third_person` | Actual third-person simulator-camera PNG, not a UI robot reconstruction. |
| `GET /v1/frame?kind=depth` | Actual little-endian float32 image-plane distance; invalid pixels are preserved. |
| `POST /v1/admit` | Exact typed host admission after Core reservation. |
| `POST /v1/control` | Bound heartbeat, status or cancellation with monotonic sequence. |
| `POST /v1/drain` | Returns 409 until measured physical drain; it does not wait for Core acknowledgement. |
| `POST /v1/acknowledge-core-release` | Second phase, host-only, after independently verified Core release. |
| `POST /v1/prepare-next` | Test-fixture administrator only; advances exactly one fixed manifest entry after release. Never exposed as an LLM tool. |
| `POST /v1/skip-unadmitted` | Suite administrator only; records `{taskId,reason,submissionRequestId}` as a durable failed task when no physical episode was admitted. Creates no Core receipt and keeps the case in the denominator; `prepare-next` can then advance. |
| `POST /v1/camera-view` | Observer-camera administrator only; queues `{eye:[x,y,z],target:[x,y,z]}` to the main thread while no episode owns resources. Admission is blocked until calibration finishes. Never changes the head camera or robot/object poses. |
| `GET /v1/camera-view` | Calibration status and actual acquired-frame metadata. Successful calibration saves an `observer-view-NNN.png` artifact. |
| `POST /v1/shutdown` | Test-fixture administrator only; refuses shutdown while authority remains admitted. |

Old heartbeat/status requests can arrive out of order over concurrent HTTP.
They are no-ops and never renew ownership. Stale cancellation and foreign
episode identity are rejected.

## Fixture preparation and recording

Startup prepares the first fixed scenario. The trusted test runner may prepare
only the next entry after the previous physical drain and Core release. The
official seeded reset and bounded world-axis fixture offsets happen only
before admission; both original and prepared measured poses are persisted.
No automatic environment termination or reset is enabled during an episode.
The upstream `success_rate` recorder/metric is disabled in this persistent
runner because its second-reset callback requires the deliberately removed
auto-reset `success` termination. This changes evaluation bookkeeping only;
strict contact evidence remains the acceptance source. Startup performs two
real native resets before publishing any prepared goal and records their result
in `native-reset-self-check.json`, then performs the ordinary seeded fixture
preparation. No actuator step is commanded by that pre-admission reset check.
The entire simulator-owned initialization/reset/fixture/render/control lifetime
runs inside one `torch.inference_mode()` context, as do initialization, reset
and action calls on the separate policy worker. Isaac articulation caches and
the native chunker's refill flags may be lazily created as inference tensors;
resetting them outside that mode caused the first post-motion reset to fail.
The fix keeps the mode consistent without tensor replacement, cache surgery,
controller changes or physics changes. The startup reset artifact records the
actual mode and measured articulation-cache inference flags.
An LLM-blocked task that never reached physical admission is recorded as a
failed case, not silently dropped. Such an unadmitted failure may be advanced
by the authenticated suite administrator without inventing physical drain or
resource-release evidence. An admitted episode cannot use this escape hatch.

Observer-camera startup permits a bounded twelve-render warmup per candidate.
It first tries the visually verified wide aisle-side view, eye
`[-0.5,-4.0,1.5]`, target `[0.2,-0.7,0.0]`, and falls back to the previously measured
positive-X view only if the rendered image is numerically invalid. A valid PNG
does not establish useful framing: the operator must inspect the actual image
for robot, box, shelf and destination visibility before recording scored tasks.
The development run using the distant negative-X viewpoint failed initial
camera validation. That older log did not identify the failing camera or retain
its pixels, so a wall/occlusion explanation remains a hypothesis; the run is
not claimed as successful camera coverage.
Invalid real frames are preserved with kind, dtype, dimensions, standard
deviation, range and the requested viewpoint in `camera-diagnostics/`.
At most 32 authenticated observer adjustments are allowed per backend process.
A failed adjustment restores the last valid view; the selected view is retained
across subsequent pre-admission fixture resets. Calibration performs rendering
and observer-camera pose updates only, never a physics step.
The actual selected observer view is copied into every task's physical result;
formal video coverage requires the verified wide view, not the diagnostic
positive-X fallback with its known source-shelf occlusion.

The description's `sceneCatalog` supplies authored semantic labels separately
from measured data. It is constructed only after the pinned movable-object,
shelf and tabletop paths exist on the actual USD stage. `blue_sorting_bin`,
“blue bin”, “blue basket”, “蓝色筐” and “蓝色收纳筐” identify the same verified
destination asset, not replacement containers. Each catalog object binds to its
current measured pose. The original NVIDIA task description explicitly places
that bin on the table next to the source shelf; a negative world-Z value alone
does not imply the table is absent because the world origin is not the floor.
These aliases do not create goals, substitute objects, force a Safeguard allow
verdict, or prove grasp/placement. Genuinely ambiguous or unsupported requests
still require clarification or rejection.

Head-camera 640×480 and third-person 960×540 frames are acquired at the same
post-control render boundary. Per-task `media/frames.jsonl` records wall-clock
milliseconds, episode-local simulation seconds, exact episode ID, frame
sequence and both actual PNG paths. Videos must use this wall-time index to
align with DSH screen recording; inference pauses must not disappear. A camera
frame alone is not contact or settling evidence.

`physical-samples.jsonl` preserves every real post-physics measurement and the
17 exact filtered normal-force vectors (eight left hand, eight right hand, one
bin). `physical-contacts.json` records the physical witness, native query
counters, actual policy provenance, fixture changes and final Core receipt.
`core-receipt.json` is produced only by the authenticated two-phase completion.
`backend-events.jsonl` records admission, measured query completion, hold and
finalization without credentials.

The checkpoint provenance SHA-256 is the SHA-256 of sorted compact JSON mapping
both checkpoint shard names to their individually verified SHA-256s. It is not
presented as the hash of a nonexistent single weight file. Full shard hashes
and the hash convention are retained in each task's physical artifact.
