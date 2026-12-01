# Native ClawSpine plugin settings

This version keeps one native DSH conversation and trajectory. Preferences belong
to the human's DSH **Settings → Plugin Settings → ClawSpine** card, not a new HR,
chat loop, or model-written policy language.

## Starting

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

Do not use `--skip-build` for the first start after updating source. The launcher
prints authenticated browser entries and opens the Dashboard on a local desktop.
The default Web port stays 8889. Settings persist independently of run directories
at `~/.local/state/clawspine/settings/native.json`. For an independent experiment,
use `--settings-file /absolute/dedicated-directory/native.json`; do not share that
file between experiments that need different observation or physics settings.

## Preferences

| Preference | Default | Meaning |
| --- | --- | --- |
| Privileged information | Off | No Isaac object catalog, object world poses/AABBs or scene-joint ground truth through the published observation API. |
| Robot observations | All selected | RGB, depth, third-person camera, joints, odometry/world pose, and contact measurements can be selected individually. |
| Allow simulation restart | On | DSH can reset this launcher's simulation through the native tool, including on an explicit human request. |
| Asynchronous simulation | Off | Off pauses physics between actions; on advances physics while the model thinks. |
| Rendering quality | Performance | Select performance, balanced, or quality. Cadence applies live; camera resolution applies on simulator restart. |
| Full sensor logging | Off | Dense sensor archives are opt-in, with RGB and raw depth selected separately. |
| Low-frequency images | On, 30 seconds | Sparse RGB evidence remains even without dense archives; can be disabled. |
| Dashboard depth | On | Shows measured depth without enabling dense depth storage. |

The model sees the current settings in runtime context. These controls restrict
published observations, not the model's freedom to create ordinary plugins or
Low Reflex modules. They do not constitute a hardened OS sandbox: arbitrary code
running with this user's process privileges is not a secure isolation boundary.
Previously observed privileged information cannot be removed from a resumed
conversation or model-created files by flipping a switch. Use a fresh session and
workspace when evaluating a sensor-only condition.

## Restart and recovery

The user can say **“重启仿真，保留这次会话和代码。”** in the native conversation.
`restart_simulation` accepts an explicit human-request indication, so a human
request does not require proof that the task is impossible. Autonomous recovery
still records a reason. Disabling restart in the plugin settings denies this tool.

Human Stop remains independent. Ordinary autonomous recovery cannot clear it;
an explicit human resume/restart request is different authority. A newer Stop
arriving while recovery runs wins. A reset terminates the old simulator epoch,
does not replay old commands, preserves conversation/source/evidence, and starts
a new attempt. It is not a successful robot task or measured physical recovery.

## Disk usage and visualization

Real-time display is not archival logging. Dashboard frames use bounded transient
storage and do not create permanent DSH attachments at camera frame rate. Images
actually returned by native tool calls remain attached to their trajectory;
turning off sensor archives must not break old tool-call images. Sparse images
and compact text preserve a useful diagnosis record. Docker's own console log is
also rotated (8 MiB × 3 files per owned container).

Depth comes from the real camera's metric `distance_to_image_plane` output. The
display converts this to a viewable image. The 3D cloud is projected from that
depth using measured camera calibration/pose, not invented points or privileged
object geometry. Disabling depth removes the corresponding model observation
and point cloud; hiding only the Dashboard depth panel does not disable the sensor.

Changes affect new output. No previous experiment files are deleted or rewritten.
Existing running processes do not automatically adopt newly compiled code.

## Validation

The initial checkpoint was committed and pushed to both `dsh` branches before
development: ClawSpine `23a6685`, Playground `2df5d11`. The pre-existing iPlanner
submodule changes were not included or modified. Subsequent fixes remain separate
from those checkpoint commits.

Targeted checks: runtime **79**, UI **122**, native simulation platform **102**,
G1/attachment integration **53**, and launcher/network/window helpers **34** tests
passed; the selected Python simulation/controller tests total **98**. Both
workspaces build. Tests include the actual installed DSH Settings
provider, mounted React editing/saving, user-requested restart after human Stop,
observation revocation, and live depth/cloud publication with **zero permanent
attachment writes**. This is separate from tool-call attachments, which remain
durable.

An isolated real Isaac/GPU-rendered Galileo infrastructure probe passed:

- Measured depth generated **2160** calibrated world-frame points. Ego/depth were
  640×480; the performance preset's observer RGB was 640×360.
- Synchronous idle physics remained at 2.0 s; asynchronous mode advanced from
  2.0 to 5.66 s; returning to synchronous mode stabilized at 5.94 s.
- Host-file settings applied live; the actor token could not mutate settings.
  Rendering preference changes reported when observer resolution needed restart.
- With full logging and low-frequency images disabled, archived image count
  stayed at 2 and raw depth archive count at 0 over the bounded check. This is
  not a long-duration disk benchmark or a measured rendering-speed comparison.
- Active probe lasted **13.084 s**: no DSH process, model requests, robot skill
  admissions or task-success claim. Its independent container was cleaned up.
  The existing user's DSH on 8889 and body on 28561 were left intact.

The first probe stopped at preflight because another workload temporarily left
insufficient GPU memory. Only after memory became free without intervention was
the isolated probe retried. Both records are retained.

[Real GPU probe result](/home/user/.local/state/clawspine/simulation-settings-probes/probe.RFvSoC/result.json).
The reusable probe is `ClawSpinePlayground/tools/vla_isaac/probe_simulation_settings.mjs`.

The same recorded real RGB/depth/calibrated cloud was rendered in the repository's
Dashboard and 3D components in a fresh, independently owned browser. **2160 points
and the 640×480 depth image were visible.** Visual QA exposed a too-dark fixed
depth range; both live previews and tool images now use the measured positive
depth P2–P98 range, with its scale labeled (near white, far black). The tested
sample's display range was approximately 0.272–1.259 m; metric data and geometry
were not changed. Software WebGL was used only in this isolated component test.
Early component-preview failures are preserved; these were test setup failures,
not simulator crashes.

[Measured depth/cloud component screenshot](/home/user/.local/state/clawspine/simulation-settings-probes/probe.RFvSoC/component-qa-adaptive/window/measured-depth-pointcloud.png),
[component result](/home/user/.local/state/clawspine/simulation-settings-probes/probe.RFvSoC/component-qa-adaptive/result.json).

New UI + a newly launched full DSH + GPU body on 8889, natural-language LLM restart
and long-running resource consumption have **not** been revalidated together in
this round. Existing processes must be restarted to adopt the source changes.
