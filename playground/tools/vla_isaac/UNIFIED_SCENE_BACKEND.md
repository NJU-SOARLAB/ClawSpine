# Scene-neutral Isaac/G1 execution backend

`docker/serve_unified_scene.py` composes a supplied **local USD** or generic
`--scene-config` registry/object data as a world,
Arena's `NoTask`, and the same 43-DoF `g1_wbc_joint` embodiment. It does not load a
benchmark manifest, success predicate, reference plan, task-specific object
catalog, hidden waypoint or reward function. A scene is an environment asset,
not a different collection of robot tools.

This backend adds two robot skills, mediated by the DSH/ClawSpine host's real
Core reservation and the host's selected human-policy/supervision components
(no particular HR session name is required by this body):

- `navigate`: a bounded world pose, handled by a low-speed local pose servo and
  the native Homie V2 whole-body controller. Physical rays stop imminent commanded-direction
  collisions; **there is no global path planner or automatically supplied route**.
  The final measured skill tolerance is 5 cm translation and 0.12 rad heading,
  checked only after the existing continuous 0.5-second physical stop. Approach
  requests stop inside 2.5 cm / 0.07 rad; the native controller needs at least
  0.06 m/s near-target walking because Homie switches to standing below a command
  vector norm of 0.05. If subsequent stop drift exceeds the public tolerance, the
  execution reports `navigation-stopped-outside-tolerance` / `failed`; it does not
  resume revoked authority, change the goal, or claim task success.
  Within 20 cm it uses native body-frame XY corrections while aligning the final
  heading, avoiding 180-degree turns to fix small lateral/overshoot errors. The
  same physical ray clearance covers forward, sideways and backward translation.
- `manipulate`: the caller's language intent, actual robot-head RGB and measured
  joint state are sent to the pinned GR00T remote policy. Its returned 50D native
  actions drive only robot actuators. The existing checkpoint was trained for
  box transfer; zero-shot cabinet, appliance and small-object competence is not
  established. Optional object/destination references are recorded with the
  request; the language intent must describe the intended interaction because
  these references do not add an oracle target to the native model input.

No operation sets an environment joint target, teleports a robot/object,
attaches a grasped body or transforms policy outputs into task-specific actions.
Only the scene and robot's initial fixture pose are set during startup. There is
no actor reset/authoring endpoint. Use a fresh process for an isolated trial.

## Optional direct whole-body experiment

`--control-mode whole_body` replaces the `manipulate` capability with
`whole_body`; `navigate` remains available. The default `vla` mode and its GR00T
path are unchanged. In whole-body mode the backend does **not instantiate** a
native VLA client and does not require a GR00T server. Homie V2 is still required:
this experiment bypasses the visuomotor policy, not the learned leg/balance
controller. The model under test runs in DSH; direct tools, code and generated
modules share the body interface. The Python low reflex is local control, not
another LLM. The older Whole-body HR is optional compatibility, not a requirement.

The single-segment request is:

```json
{
  "upperJointPositions": {"left_shoulder_pitch_joint": -0.2},
  "velocity": {"frame": "body", "vx": 0.0, "vy": 0.0, "wz": 0.0},
  "durationMs": 1000
}
```

These are absolute **robot** joint angles in radians, not scene-joint writes.
The editable joint group comes from the loaded native WBC's `upper_body` group
(currently 28 arm/hand joints), not a hard-coded HTTP or HR name list. The public
`description.wholeBody` supplies its actual articulation soft joint limits,
mapping, units and resolved experiment limits. The low-reflex controller alone
checks this group, joint limits and optional experiment limits against the
retained applied command state (measured state initially/after cancellation); it rejects invalid targets before issuing movement,
then uses the ordinary measured-stop/drain lifecycle. No target is silently
clamped. Omitted upper joints retain the last actually applied upper setpoint,
falling back to measured position when no retained target exists. The
example is a shape illustration, not a certified safe command from an arbitrary
initial pose.

Each segment uses positive **simulated** milliseconds in native 20 ms increments.
The local 50 Hz controller linearly interpolates upper joints while forwarding body
velocity (`+vx` forward, `+vy` left, `+wz` counter-clockwise yaw): translation norm
has an optional default limit of 0.25 m/s and yaw rate 0.4 rad/s. The other
experimental defaults are 0.5 rad/s joint interpolation and 2000 ms per segment.
Optional `bodyPosture` now exposes native Homie V2 pelvis height and torso RPY
instead of forcibly resetting them to 0.75 m / zero. At the segment boundary, without waiting for another LLM response, base
velocity becomes zero and a fixed `commanded-upper-hold` retains the last
**actually applied** upper and posture setpoints through the measured-stop/Core-release
handshake and subsequent navigation or segment starts. This preserves controller
preload under tracking lag; it neither detects nor guarantees a grasp. Cancel,
error, owner loss and budget stop use `measured-hold`, clear retained upper
targets and override an already draining normal completion. Posture references
remain held, so cancelling a crouch does not issue an unsolicited stand-up. Both modes require
actual measured quiescence; events and stop measurements identify the selected
mode. Balance-owned joint angles are not retained from an arbitrary command;
the native learned controller still owns them. The legacy VLA mode is unchanged. Multi-step behavior
requires the caller to observe and submit another segment, or a registered local
module to close the loop within a segment. Task outcome is
still the outer evaluator's responsibility.

This boundary-hold change was made **after** the September 13 stage-1 model
experiment budget ended. CPU tests cover tracking lag, normal completion,
navigation/partial/registered-reflex continuity and cancellation; it has not been
revalidated as a physical grasp-and-carry success. The recorded experiment used
the earlier measured-hold-at-every-boundary behavior.

These are replaceable **low-reflex experiment defaults**, not extra safety policy
duplicated in Core, the HTTP transport or the HR prompt. Optional
`--whole-body-config /path/to/limits.json` overrides individual values; a missing
key retains its default and explicit `null` removes that experiment limit:

```json
{
  "maxJointSpeedRadps": 0.8,
  "maxTranslationMps": 0.3,
  "maxYawRateRadps": null,
  "maxDurationMs": 4000,
  "maxPelvisSpeedMps": 0.2,
  "maxTorsoSpeedRadps": 0.5,
  "maxBaseTiltRad": 1.3
}
```

### Native posture and recoverable execution failures (2026-09-13)

The current native Galileo body is **Homie V2, not SONIC**. The upstream Arena
action already forwards native action index 46 to `base_height_command` and
47–49 to `torso_orientation_rpy_cmd`; Homie puts these values into its learned
policy observation. The missing capability was our adapter: both direct segments
and registered Python modules forced those four values to standing defaults and
advertised a fixed pelvis. A separate unconditional `height < 0.45 m` stop also
misclassified an intentional low posture as a fall.

Both direct calls and Python `step(...)` output now accept this optional object:

```json
{
  "upperJointPositions": {},
  "velocity": {"frame": "body", "vx": 0, "vy": 0, "wz": 0},
  "bodyPosture": {
    "pelvisHeightM": 0.55,
    "torsoOrientationRpy": {"roll": 0, "pitch": 0.15, "yaw": 0}
  },
  "durationMs": 1500
}
```

This is an interface example, not a prescribed recovery plan. Python step output
omits `durationMs`. A missing posture field retains its last applied reference.
Direct calls interpolate posture across the segment; modules use local per-tick
slew (default height 0.2 m/s and each torso axis 0.5 rad/s). Configuration is in the
same low-reflex JSON, not duplicated as task policy in Core. There is no invented
certified height/reachability range: the API explicitly reports it as unknown.
These are controller references, never root/joint teleports, and cannot guarantee
a particular floor pickup. The model must inspect `bodyPosture.pelvisHeightM`
(measured above the configured support floor), `bodyPosture.command` (the actual
native WBC goal), link poses, contacts and real cameras.

In whole-body mode the standing-height cutoff is removed. A configurable
base-tilt guard (1.3 rad, `null` disables) and a root-below-support-floor check
stop the current physical execution only. Neither interprets a dropped object,
latches an emergency, nor resets a task. Original VLA-mode behavior is retained.

Source audit: pinned Arena checkout
`aad4f25f44cc439c363c2b60f1fd170dfd10d2a5`,
[`G1DecoupledWBCJointAction`](https://github.com/isaac-sim/IsaacLab-Arena/blob/aad4f25f44cc439c363c2b60f1fd170dfd10d2a5/isaaclab_arena_g1/g1_env/mdp/actions/g1_decoupled_wbc_joint_action.py)
and [`G1HomiePolicy`](https://github.com/isaac-sim/IsaacLab-Arena/blob/aad4f25f44cc439c363c2b60f1fd170dfd10d2a5/isaaclab_arena_g1/g1_whole_body_controller/wbc_policy/policy/g1_homie_policy.py).
SONIC separately documents squat/kneel modes in its
[official controller guide](https://github.com/NVlabs/GR00T-WholeBodyControl/blob/main/docs/source/tutorials/keyboard.md).
Those capabilities are not evidence that this Homie deployment has run SONIC.

Validation for this change is CPU contract, tensor playback, native loop mocking
and TypeScript transport/schema tests; no physical crouch, ground pickup or new
LLM task was run. Earlier videos retain their original failed outcomes.

The resolved values appear in `description.wholeBody.experimentLimits`.
Finite native actions, the actual robot-only joint mapping/asset limits,
ownership/deadlines, segment-end zero velocity, cancellation and measured stop
remain necessary even with experimental limits disabled. The main launcher must
freeze a supplied configuration with the run's other inputs; do not change its
contents during an admitted trial.

`whole_body` admissions require `maxPolicyQueries: 0`. Evidence records
`wholeBodyControlSteps`, `whole-body-segment-started`,
`whole-body-joint-velocity-homie-v2` control samples and final measured joint
residuals. `nativeControlSteps` and native GR00T query counters remain zero.
This is not an IK solver, grasp planner, self-collision guarantee or hardware
safety certification; GPT-generated joint targets can be physically ineffective.

## Runtime Low Reflex modules (thin RSI stage 1)

`--robot-workspace /agent-workspace` enables trusted Python modules from the
model's writable task workspace. Register a relative `.py` file with
`POST /v1/low-reflex/register {"name":"my_module","sourcePath":"module.py"}`.
It must define `step(observation, elapsed_s, parameters)` returning exactly
`{"upperJointPositions": {jointName: absoluteRadians}, "velocity":
{"frame":"body","vx":mps,"vy":mps,"wz":radiansPerSecond}}`.

Execute via the ordinary `whole_body` admission, replacing its direct request
with `{"reflex":{"name":"my_module","parameters":{}},"durationMs":1000}`.
`version` is optional in the reference; admission resolves and records its exact
source SHA. The callback actually runs on every 20 ms **simulation** control tick
with fresh public observations and elapsed simulation time. It receives no
simulator handle, goal predicate, IK solution or task trajectory. Configured
joint slew is applied to its setpoints each tick; direct-segment interpolation
semantics remain unchanged. The normal owner/cancel/stop/Core pipeline applies.

`GET /v1/low-reflexes` lists loaded modules and versions.
`POST /v1/low-reflex/unregister {"name":"my_module"}` removes future lookup;
an already admitted action retains its captured callable. Re-registering captures
new source bytes and affects later admissions only. Actual source bytes are
archived under `low-reflex-sources/<sha256>.py`, with registration/load/error/tick
and action evidence. `lowReflexTicks` is measured callback completion, not task
success. A callback exception requests normal measured stopping.

This is **trusted workspace code, not a security sandbox**. Python imports and
module construction are allowed; a malicious or non-terminating callback is not
isolated from the body process. Strong code isolation, resource scheduling and
arbitrary runtime state migration are explicitly future work. The user/human
policy forbids bypassing robot APIs to mutate the world; this implementation
does not pretend arbitrary Python is incapable of doing so.

## Scene configuration and body-model observations

`scenes/galileo-single-box.json` loads the original Galileo Registry background
at its authored `(4.420,1.408,-0.795)` offset and two original dynamic objects.
The scene has no task/reset/reward program. The corresponding original robot
root is `(0,.18,0)`, so use `--spawn '0,.18,-.78,0'` (floorZ convention).
The fixture is assembled once before admission, never through actor commands.
Other scenes can use the same data schema; no Galileo-named execution API exists.

Public observations now additionally contain:

- Configured dynamic objects' actual PhysX pose, velocity and a conservative
  initially composed AABB transported by their live rigid pose. This is not an
  interior-volume, support-contact or reachable-space oracle.
- `kinematics.links`: actual palm/wrist/torso link frames and velocities.
- `kinematics.jacobians`: actual world-frame palm Jacobians, six rows in
  `vx,vy,vz,wx,wy,wz` order and explicitly named upper-joint columns. Floating-base
  columns are omitted. These are link-origin Jacobians, not finger-tip Jacobians.
  Kinematics has its own actual control-boundary sequence/simulation stamp.
- `description.robotModel`: actual loaded USD joint anchors, axes, limits and
  parent/child frames. This is robot model data, not prewritten IK.
- Optional data-configured contact sensors: actual normal-force vectors in world
  coordinates, resolved body/filter names and availability. Zero/absent force is
  never synthesized into a grasp or task-success claim.

The observation interface is deliberately richer than egocentric pixels for this
development stage. DSH may use it to author its own controller; report this
privileged simulation assistance rather than calling the result vision-only.

## Interface and observations

All endpoints bind to loopback, require bearer authentication and cap incoming
requests at 16 KiB. The separately generated administrator token cannot use the
actor endpoints; the actor token cannot read administrator audit state.

| Actor endpoint | Meaning |
| --- | --- |
| `GET /v1/describe` | Body, policy provenance, skills and declared observation interface; no task goals |
| `GET /v1/observe` | Actual robot pose/joints and public generic scene catalog/measurements |
| `GET /v1/frame?kind=rgb\|depth\|third_person` | Actual PNG head/observer RGB or little-endian float32 metre depth |
| `POST /v1/execute` | Identity plus existing Core reservation, skill, request and bounded budgets |
| `POST /v1/control` | Monotonically sequenced heartbeat, status or cancel for the exact owner identity |
| `POST /v1/drain` | Read a **measured** stopped/failed/cancelled physical execution receipt |
| `POST /v1/acknowledge-core-release` | Acknowledge host-side release only after physical drain |
| `GET /v1/low-reflexes` | Loaded workspace controller names and source versions |
| `POST /v1/low-reflex/register` | Capture/compile a workspace Python controller version |
| `POST /v1/low-reflex/unregister` | Remove future lookup; preserve active captured execution |

`GET /v1/audit-snapshot` is administrator-only. Per-physics-update `audit.jsonl`
records real scene joint positions and velocities from PhysX articulation tensor
views, robot proprioception, control source, execution identity and clock. The
outer evaluator determines whether the natural-language task was accomplished.
`stopped` is a controller outcome, **not semantic task success**.

The declared public observation interface is **not visual-only**: it includes
generic top-level composed USD labels/IDs and initial AABBs, plus live environment
joint positions/velocities and their authored units/limits. The AABBs are explicitly
not a navigation map or reachability proof. The benchmark must freeze and disclose
this simulator-provided semantic interface. It must not mistake it for learned
visual perception. No private task predicate or author-selected route is present.

Frame metadata includes immutable pixel sequence, actual simulation time, original
UTC capture time and a per-process Linux monotonic clock identity. Stream age is
computed from the actual monotonic capture at each read, with a 2-second maximum;
old pixels are not marked fresh. Depth retains actual invalid/infinite sensor
values rather than replacing them with fictional distances.

## Timing and safety scope

Physics is CPU PhysX at 200 Hz; native control is 50 Hz. Rendering and remote
GR00T inference use the actual GPU. Physics is paused between skills and while
waiting for native policy inference, following the fixed-step evaluation model;
wall time and simulation time are reported separately. An independent 1-second
owner watchdog remains active, revokes late policy output and requests measured
hold. Neither rendering nor network backpressure holds that watchdog's lock.

Stop completion requires measured base linear speed ≤0.1 m/s, base angular speed
≤0.2 rad/s and maximum upper-joint speed ≤0.2 rad/s continuously for 0.5 seconds.
An uncertain/unmeasured stop is not acknowledged as drained. There is no learned
intent Safety Kernel in this backend; this controller plumbing is not a claim of
general physical safety or real-hardware certification.

## Development evidence, separate from scored trials

Run the container-only development canary from the workspace:

```bash
ACCEPT_EULA=Y node ClawSpinePlayground/tools/vla_isaac/probe_unified_scene.mjs
```

It uses a private labeled container, fresh scene, direct **development** requests
(no native DSH session, no actual Core, no model), and records actual standing,
navigation, measured stop, camera bytes and an intentionally missing-heartbeat
physical stop. This proves body/interface integration only, not task success.
The pinned source kitchen is layout 1/style 1; the same backend executable accepts
other local scenes. Only its supplied environment asset and startup fixture vary.

2026-09-12 development canaries:

- `~/.local/state/clawspine/unified-scene-probes/2026-09-12-VdJ0iF`: real kitchen
  G1 navigation and measured stop; 43 robot joints, 48 measured scene DOFs.
- `~/.local/state/clawspine/unified-scene-probes/2026-09-12-FS2G4u`: actual PNG/depth
  contracts, navigation and 1-second missing-owner-heartbeat stop. Both own
  containers were stopped and removed; no foreign GPU service was changed.
- `~/.local/state/clawspine/unified-scene-probes/2026-09-12-Tl9Qwx`: tightened
  forward-only approach **failed** after its wall budget. Final translation
  residual was 4.57 cm, but heading residual was 2.637 rad: bearing-to-small-XY
  errors caused needless turns. Its original source/results remain unchanged.
- `~/.local/state/clawspine/unified-scene-probes/2026-09-12-xAcrtj`: startup refused
  for insufficient free VRAM; no container or physical trial was started.
- `~/.local/state/clawspine/unified-scene-probes/2026-09-12-u5gj6Y`: the final
  body-frame XY fine approach passed an actual 0.5 m navigation request, with
  stopped residual **0.03643 m / 0.01560 rad** and the original continuous
  0.5-second measured-stop requirement. A second real command with intentionally
  missing heartbeat failed safely after measured stop. Its own container was
  cleaned; the unrelated Ollama GPU process was left untouched.

The probe defaults to its own loopback port 28563 (override with `--port NUMBER`)
and does not connect to or stop an existing DSH/backend deployment. Updated
canaries command a 0.5 m goal from their measured settled start and require the
new explicit stopped-pose convergence measurement; older evidence keeps its
original, looser controller configuration and is not retroactively upgraded.

Native yaw semantics were checked against the pinned `G1DecoupledWholeBodyPolicy`
and `G1HomiePolicyV2`: `navigate_cmd[2]` is angular velocity, not absolute heading.
Its command observation uses `[2, 2, 0.5]` scaling; torso RPY is a separate input.
Actual earlier native-DSH navigation audit also confirms matching signs: mean
positive yaw command +0.2477 produced +0.4551 rad measured yaw change, whereas
mean negative −0.1957 produced −1.2581 rad. The correction fixes the outer pose
servo; it does not reinterpret native action fields based on an LLM diagnosis.

These are development artifacts, not scores or a replacement for native DSH
multi-task evaluation. The old Galileo 7/10 single-skill regression is unchanged.

## Native plugin preferences, sensor retention and calibrated depth (2026-09-14)

The launcher mounts the host-owned settings directory read-only and supplies
`--settings-file /runtime-settings/native.json`. The simulator reloads atomic
host edits once per wall-clock second. `GET /v1/settings` reports current settings
and whether an observer-resolution change requires a restart. Optional
`POST /v1/settings` requires the separate **admin** token; the ordinary actor
cannot grant itself privileged observations. Native DSH's human plugin-settings
page persists the shared file, rather than handing the model the admin token.

Defaults match the native runtime exactly: `privilegedInfo=false`, all robot
observation channels enabled, `allowSimulationRestart=true`,
`asyncSimulation=false`, `renderQuality=performance`, `logging.full=false`,
`logging.lowFrequencyImages=true`, `logging.lowFrequencyIntervalS=30`, and
`dashboard.showDepth=true`. Explicit privileged mode overrides the individual
observation switches. The private loopback infrastructure transport retains the
complete measured state needed by Core; public native tools and Python LR
callbacks apply the selected observation channels. Robot model/link metadata
is ordinary proprioception, not the composed scene catalog. Default contacts
include only measured force reactions on robot links: object-object contact,
static object IDs and scene USD/filter paths are not a robot tactile sensor.
Trusted arbitrary Python/host modules remain **not a security sandbox**.

In compact mode, all admission/stop/recovery/module events remain, while detailed
physics audit is sampled at one wall-clock second during execution and ten
seconds at idle, plus state transitions. 50D control trace events are sampled at
one wall-clock second. Live RGB/depth are bounded current-frame buffers, not
new disk files on every dashboard refresh. The simulator archives only one RGB
and third-person pair per 30 wall-clock seconds by default. Turning off the
low-frequency option disables that archive too. Full sensor logging is explicit
opt-in; `logging.rgb` and `logging.depth` independently select continuous RGB
and raw depth files. Tool-call image evidence is kept by DSH's separate tool
archive and is not deleted by simulator retention. Existing old run artifacts
are not pruned, rewritten or retroactively claimed to have compact logging.

Agent-paced mode freezes physics between skills and while native policy inference
is pending. Async mode advances the actual fixed-step physics independently of
LLM/tool waits, using the retained upper/posture hold and zero base velocity
between skills, at **at most wall-clock realtime**. Owner watchdog and active
skill authority are unchanged. This is neither a new robot goal nor a hard
real-time promise; hardware may run slower than realtime.

Rendering presets retain the native ego-camera resolution and G1 embodiment:

| Preset | RTX sensor interval | Dashboard capture interval | Observer resolution |
| --- | --- | --- | --- |
| performance | 0.10 simulated seconds | 0.50 wall seconds | 640×360 |
| balanced | 0.05 simulated seconds | 0.25 wall seconds | 960×540 |
| quality | 0.02 simulated seconds | 0.10 wall seconds | 960×540 |

Cadence and documented RTX shadow/reflection/global-illumination toggles update
live. Observer resolution changes on scene creation only; the settings receipt
truthfully reports `renderRestartRequired` until that size has been applied.
Performance disables those expensive lighting effects, balanced enables shadows,
and quality enables all three. These are rendering changes, not reduced physics
fidelity, scene edits, pose teleports or a controller replacement.

Depth remains the actual `distance_to_image_plane` sensor, little-endian `32FC1`
metres. `GET /v1/frame?kind=depth` includes `X-Frame-Intrinsics` (actual K values)
and `X-Frame-Camera-Pose` (measured world pose, ROS optical +x right/+y down/+z
forward, xyzw quaternion). `GET /v1/pointcloud` projects those measured samples
into a bounded ≤2,400-point cloud, skips invalid/infinite depth, and includes
corresponding measured RGB colors, timestamps, calibration and camera-local
points. It is not a raycast into privileged scene geometry or an inferred map.
With odometry disabled the native platform publishes only camera-local points;
with depth disabled neither depth nor the derived cloud is a model observation.

Projection correction (2026-09-14, subsequent round): calibration now comes from
the **same render product's `CameraParams` annotator**, not IsaacLab's cached K
or initialization pose. The pinned `CameraCfg.update_latest_camera_pose` defaults
to false; leaving it off paired new moving-camera depth with the spawn extrinsic.
It is now enabled, but its USD Xform can still be stale under Fabric, so it is
recorded only as a diagnostic, not a calibration authority. The independent pose
check composes the real PhysX `head_link` pose with the actual configured sensor
mount. On the isolated rendered sample `probe.EyXcXZ`, actual `fx=fy=461.760439`
whereas CameraData returned `fx=fy=156.075027`: the cached calibration described a
different FOV, not just a vertical scaling problem. The renderer's actual matrix
is authoritative and no FOV, image, sensor mount, controller or embodiment is
changed to compensate.
The row-vector OpenGL view is inverted once, its translation converted once from
stage units to metres, and its orientation converted to ROS optical. Raw metric
depth is not rescaled. `calibration` in the internal cloud response records the
rendered projection/view, old K, USD cache residuals and independent PhysX-mount
residuals. Public native
point-cloud metadata carries actual intrinsics and (only with odometry allowed)
the per-frame camera world pose, so the viewer can choose a sensor-side view
without re-transforming already-world-frame points.

CPU contracts:

```bash
python3 -m unittest discover -s tools/vla_isaac/docker -p test_simulation_settings.py -q
python3 -m unittest discover -s tools/vla_isaac/docker -p test_unified_scene.py -q
```

An explicitly isolated GPU infrastructure smoke (no DSH, model query, robot
skill admission or task evaluation) is available as:

```bash
ACCEPT_EULA=Y node tools/vla_isaac/probe_simulation_settings.mjs --port 28661
# Optional: keep this small probe's evidence off a nearly full home filesystem.
ACCEPT_EULA=Y node tools/vla_isaac/probe_simulation_settings.mjs --port 28661 --output-parent /tmp/clawspine-camera-probes
```

It checks a free separate port and ≥12 GiB free GPU capacity, starts its own
labelled Galileo G1 container, allows five minutes to boot and at most sixty
seconds of active checks, captures actual depth/RGB/calibration/cloud, verifies
paused/async/paused clock behavior, settings authority and bounded image logs,
then removes only its own container. A failed capacity check does not stop or
unload someone else's model/server. JSON receipts and a few measured images are
stored under `~/.local/state/clawspine/simulation-settings-probes/`.
It additionally checks each sampled world's point's inverse projection against
its actual source depth pixel, compares rendered/PhysX-mount camera pose independently,
and requires measurable extrinsic changes during the existing standing hold.
No sufficient motion means an explicit inconclusive/failing check, not a guessed
pass. CPU tests cover an anisotropic/off-centre pinhole, a rotated planar surface,
centimetre stage units and camera translation/rotation between two frames.

Earlier isolated GPU receipt (2026-09-14): `probe.RFvSoC/result.json`, active
13.084 seconds, **zero** DSH/model queries or robot skill admissions. It captured
640×480 measured RGB/32FC1 depth and 640×360 observer RGB, projected **2,160**
measured points, held simulation time at 2.00 s in default mode, advanced to
5.66 s asynchronously, and held at 5.94 s after switching back. Actor setting
self-escalation was rejected; administrator settings and host-file hot reload
worked. Sensor archive stayed at two PNGs / zero depth files after disabling
periodic images. Captured artifacts totalled about 2.71 MB including one explicit
raw-depth evidence frame; this is not a universal long-duration storage estimate.
This earlier probe checked stream availability/retention, not correctness of
rendered calibration: its old world cloud is retained as pre-fix evidence and
must not be presented as verification of the projection correction above.
The owned probe container was stopped/removed and user ports 8889/28561 retained
their existing service. An earlier capacity-only attempt `probe.UPkXv1` was
blocked before Docker start while another model used GPU memory; that workload
was left untouched and capacity later became available independently.

Verified projection-correction receipt: `/tmp/clawspine-camera-probes/probe.NHw9Gl/result.json`
(2026-09-14), **13.104 s** active checks, **zero** DSH/model queries or robot skill
admissions, owned container cleanup verified. The actual RTX camera's
`fx=fy=461.760439` corresponds to 69.4439° horizontal FOV, not the old K's 128°.
All **2,160** world points reprojected through the independent renderer view and
projection matrices to their measured source pixels, maximum error **0.014091 px**
(including 5-decimal metre cloud rounding). Rendered world camera pose agreed
with actual PhysX `head_link` plus its configured mount within **6.74e-9 m /
1.12e-7 rad**; during asynchronous standing hold the camera moved **0.024308 m /
0.005678 rad**, with the independently measured post-motion mount residual still
below **4.43e-9 m / 1.04e-7 rad**. Every one of the 10 Python files in that probe's
runtime snapshot matched the current source byte-for-byte. Evidence is about
2.75 MB, including one measured raw-depth frame; no old recordings were deleted.

`probe.EyXcXZ` is retained as a failed **validation-assumption** attempt: its
rendered point/pixel check already passed, but comparing against CameraData's
USD view incorrectly treated that stale view as truth. Its measured discrepancy
was 8.15 cm / 0.0561 rad. The final probe changed the independent check to actual
PhysX body measurements; it did not loosen tolerances or alter physics. The
capacity-only `probe.tbdHhC` did not start a container while another workload
occupied GPU memory. Related CPU tests pass: 25 settings/depth, 30 transport,
8 G1 primitives, 26 whole-body and 15 RSI primitives (**104 total**). Native
TypeScript platform tests (**102**), typecheck and build pass. This is projection
and simulation infrastructure verification, not an LLM or robot-task success.
