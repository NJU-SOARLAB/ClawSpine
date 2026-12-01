# Native point-cloud calibration and provider inheritance

This follow-up repairs infrastructure, not robot task policy. Existing sessions,
simulation evidence and the user's running services are not rewritten.

## Point-cloud diagnosis

The previous GPU probe established that real depth samples reached the Dashboard;
it did **not** establish correct alignment while the camera moved. IsaacLab's
`CameraCfg.update_latest_camera_pose` defaults to `False`: the camera data then
contains its initialization pose even when the camera is robot-mounted. Pairing
that pose with a later depth image produces the wrong world-space cloud. Enabling
the refresh flag alone is not sufficient proof: in the pinned Fabric-backed GPU
run, CameraData still disagreed with the render pose. It is retained as diagnostic
data, not used as the authority for point-cloud placement.
See the [upstream CameraCfg contract](https://isaac-sim.github.io/IsaacLab/v2.3.1/_modules/isaaclab/sensors/camera/camera_cfg.html).

Calibration must belong to the actual render product: image dimensions, both
focal axes, depth convention, camera view transform and stage units must agree.
The [NVIDIA CameraParams interface](https://docs.omniverse.nvidia.com/extensions/latest/ext_omnigraph/node-library/nodes/omni-replicator-core/cameraparams-1.html)
exposes the render projection, view transform, aperture and unit scale. This is
sensor calibration, not a privileged scene-object query. Fixing visualization
must not change the robot camera's field of view or substitute object geometry
for measured depth.

The first new measured sample confirmed cached `fx=fy=156.0750` versus actual
rendered `fx=fy=461.7604` pixels: roughly a 2.96× error in transverse scale when
using the old K. This is an actual render/cached-calibration disagreement, not
merely an assumed non-square pixel problem. The corrected 2,160 world points
reprojected through the recorded view/projection matrices to source pixels with
maximum error 0.0141 pixels. That probe's independent CameraData comparison failed;
its failed record remains separate from subsequent verification.

The UI must also distinguish a world-space cloud from a camera-optical cloud.
When odometry is disabled, a sensor-origin preview cannot be overlaid with a
world-space robot, trajectory or anchors as if their transforms were known.

## Provider diagnosis

The isolated native profile explicitly disabled `llm-deepseek`. The launcher also
removed key/token environment variables before creating the isolated DSH process,
without restoring provider credentials in native mode. A key correctly configured
on the host could therefore be unavailable in the new instance.

Provider reuse belongs at the DSH profile/credential boundary, not in the robot
plugin. Session history, browser authentication and body-control tokens must
remain instance-specific. Reusing provider settings must not silently change the
requested default model, start an OAuth login, or log credential values.

The implementation now inherits from `--provider-dsh-home`, then the invoking
`DSH_HOME`, then `~/.dsh`. It uses native provider settings and the native shared
credential store, forwarding provider environment variables only to DSH. Existing
instance choices win; the initial GPT-6 model stays unchanged. See
[provider inheritance and its exact scope](native-provider-inheritance.md) for
precedence, supported literal Web-profile configuration and the opt-out flag.

## Apply the changes

Stop the old launcher normally, then start a new instance without `--skip-build`:

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

The native browser entry remains `http://127.0.0.1:8889`. The launcher prints the
first-link authentication URL and opens it in a graphical desktop. A browser
refresh or body-only restart cannot update an old launcher's frozen Python
snapshot, so this update needs a new launcher instance.

## Verification (2026-09-14)

- Both pinned workspaces build successfully. Relevant tests passed: native
  runtime 79, UI 129, native platform 102, Python simulation/projection 104,
  launcher/provider/window/subscription 37. Working-tree credential scanner and
  `git diff --check` passed.
- Actual DSH alpha credential service and `--dump-config` tests passed. A local
  read-only resolver smoke selected the real DeepSeek key from the invoking
  environment; no provider request was sent. This does not prove API entitlement
  or a successful generation.
- GPU probe `/tmp/clawspine-camera-probes/probe.NHw9Gl/result.json` passed in
  **13.104 active seconds**, with zero DSH/model requests and zero robot skill
  admissions. It used the existing standing controller in an isolated Galileo
  G1 instance; the user's 8889/28561 services were untouched.
- Its 2,160 points reprojected within **0.0141 pixels**. Render-derived camera
  position and orientation agreed with the independently measured **PhysX
  head_link + configured sensor mount** within `6.75e-9 m` / `1.12e-7 rad`.
  After 2.43 cm of actual standing-controller camera motion, extrinsics updated
  and agreement remained within `4.43e-9 m` / `1.04e-7 rad`. No object oracle,
  teleport or commanded robot motion was used.
- Settings pause/async/pause, observation permissions and compact archive checks
  also passed. The probe container was removed and cleanup verified. Artifacts
  before component QA were approximately 2.75 MB; existing data was not deleted.
- Earlier `probe.tbdHhC` stopped at capacity preflight without a container;
  `probe.EyXcXZ` failed the stale CameraData comparison and was cleaned up. Both
  records remain. The latter established why CameraData could not be the
  independent pose reference; its thresholds were not relaxed to claim success.

The Browser skill's connection failed before browser selection in this session.
Display QA uses the existing isolated Chrome/Xvfb component-preview helper,
recorded real sensor data and the actual Dashboard/RobotScene components, not the
user's browser profile. It is **not** a full new DSH + live GPU + LLM trial.
The final sample's component QA passed at
`/tmp/clawspine-camera-probes/probe.NHw9Gl/component-qa/result.json`; its screenshot
is `component-qa/window/measured-depth-pointcloud.png`. All 2,160 points and the
640×480 depth image loaded in the actual components. Recorded frames correctly
display STALE, and the fixture does not load a URDF (NO MODEL); neither is claimed
as live robot/model integration. The isolated browser was closed and its temporary
profile removed. Total preserved camera-probe artifacts are about 6 MB.

An early provider test fixture used the wrong Context initialization and its
failed assertion accidentally echoed an existing key in tool diagnostics. The
fixture was corrected; real-key checks now compare booleans only. No match was
found in this change's source/artifacts, and temporary provider fixtures were
removed. The user was informed and advised to rotate the key; no rotation was
performed automatically.
