# Binocular observation interface

Two parallel head cameras share the original head mount, displaced symmetrically
by a configurable **65 mm baseline**. This is a research assumption, not measured
hardware calibration. The body/controller is unchanged.

| Observation | Default tool output | Native sensor | Field of view |
| --- | --- | --- | --- |
| Left / right RGB | 960 × 540 | **1920 × 1080** | 120° H × approximately 88.5° V |
| Left / right depth | 960 × 540 | RTX distance, sampled from the RGB raster | Same as RGB |
| Third-person | Render-quality preset | Independent observer | Separately configured |

Use `read_camera({})` for routine left-eye perception,
`read_camera({eye:"right"})` for the other eye, and
`read_camera({resolution:"full"})` only for fine detail.
`read_depth({eye:"right"})` supplies right-eye depth; the local transport retains
its 32FC1 metric buffer. Full resolution does not expand observation privileges.
Match clock/sequence before triangulating separately requested frames.

HTTP selectors remain `/v1/frame?kind=rgb&eye=right&resolution=full` and
`/v1/frame?kind=depth&eye=right`. Defaults are left/half; depth is never upscaled.

## Simple native projection

Render **1920×1080 directly**, with square pixels. Set horizontal FOV to 120° and
derive vertical FOV from the aspect ratio:

```text
fx = fy = width / (2 tan(horizontalFov / 2))
verticalFov = 2 atan(height / (2 fy)) ≈ 88.507°
```

There is no alternate 1920×1108 raster, crop, pixel-aspect override or ISP
compensation. The earlier exact-90° implementation was unnecessary and has been
removed. `verticalFovDeg` is no longer an independent configuration input.

Every exposure uses actual Replicator CameraParams projection and view matrices
for K and pose. Coordinate transforms and near-field point-cloud precision are
retained. Half RGB and depth sample native pixels `[::2, ::2]`, scaling
`fx, fy, cx, cy` by one half. No depth averaging across object boundaries.
Cloud points use native depth/RGB/K, with source pixels for reprojection checks.

Depth is RTX `distance_to_image_plane` in metres, **not stereo matching** with
correspondence errors or realistic sensor noise. There are two RGB/depth render
products plus the observer. Half requests save network/context, not native GPU
render work. Render-quality presets control cadence/lighting; sparse logging
remains the default.

## Configuration

`--camera-config /path/rig.json` overrides these defaults before launch:

```json
{
  "width": 1920,
  "height": 1080,
  "horizontalFovDeg": 120,
  "baselineM": 0.065
}
```

New optics start a new observation configuration. Do not retroactively relabel
the prior ISP benchmark or infer VLA performance on a changed camera.

## Verification

CPU tests cover square-pixel K/FOV at multiple aspect ratios, half-resolution
rays, per-eye mounts, near-field cloud precision and transport. GPU acceptance
requires the actual probe result, not these configured values.

## GPU evidence

### Current native-1080p GPU smoke (2026-09-15, Asia/Shanghai)

The simplified implementation passed in the pinned local Isaac 5.1 image:
both native PNGs 1920×1080; measured FOV 120.0000025°×88.5071584°;
`fx=fy=554.2562302`; baseline 0.0649999976 m; distinct left/right images.
Default RGB and depth are 960×540. All 2,304 cloud samples overlap the exported
depth grid; maximum independently reprojected pixel error is 0.001100 px.
The original measured extrinsics still match the independent PhysX head mount.
Async/sync switching and sparse-log/settings checks also passed.

Evidence: `/tmp/clawspine-native1080p-20260915/probe.BwK030/result.json` on the
development host. Active checks took 13.691 s after cold startup. No DSH/model
query or robot skill admission occurred. The owned container and 4.47 GB private
cache were removed; about 4.40 MB of evidence remains. Both workspaces' complete
checks and the 63 pinned-container camera/backend CPU tests passed.

### Earlier implementations

The following records remain unchanged in meaning. In the first attempt,
88.507° was rejected only because we had imposed an unnecessarily exact 90°
vertical requirement. That geometry now meets the clarified camera requirement;
the old failure record is not rewritten.

### Local GPU attempts (2026-09-15, Asia/Shanghai)

- `probe.jbsSw5`: rejected the old pixel-aspect implementation with actual
  120.0000025° × 88.5071584° projection. About 113.3 s including startup/cleanup;
  observed total VRAM reached 14,523 MiB from a 7,782 MiB preflight baseline.
  This was an optics failure, not task evaluation.
- `probe.f43Xes`: tested the corrected raw-raster/ISP source with private
  Kit/XDG cache. Before camera readiness, a foreign Ollama process independently
  loaded 32,994 MiB, reducing free VRAM from 39,013 to 3,888 MiB. The outer
  developer stopped only the label-verified probe to avoid OOM pressure.
  This is a resource interruption, **not a GPU verdict on the corrected camera**.
  About 223.7 s including cleanup. The owned process was sampled at 2,130 MiB
  during initialization; this is not its eventual steady-state/peak memory.

Both owned containers were removed; the second attempt's private 1.218 GB cache
was also removed. Neither attempt queried a model, admitted a robot skill or
restarted the user's DSH/Isaac. Evidence is retained under
`/tmp/clawspine-stereo-20260914/`; the second record includes a separate
`resource-interruption.json` explanation. Corrected-source CPU tests passed
(31 unified transport, 6 stereo, 25 settings/depth; platform 103 plus typecheck/build).
A subsequent dedicated-GPU check completed on the cluster; see below.

### Dedicated RTX 4090 acceptance

Job49765 (`clawspine-stereo-smoke-20260915-e`) completed with two distinct
1920×1080 delivered RGB frames, measured120.0000025°×89.9735063° FOV and
0.0649999976m optical-centre separation. The body exited cleanly. It admitted
no robot skill and queried no model; this is sensor/standing acceptance.
The raw cloud contained2,368points from1920×1108 raw rays.

Close-range reanalysis of the saved GPU rays found five-decimal world-coordinate
rounding introduced0.095864px error at about5cm range. Seven decimals reduce
that same-data reprojection error to0.001235px without relaxing the0.03px gate.
The correction has a CPU near-field regression and was included in the subsequent
two-worker native Flash batch (job49793). That batch completed1/2 physical
image/action/feedback chains and0/2 transfers; it is not a successful grasp demo.

The main workspace report is `docs/benchmarks/parallel-rsi-20260915-report.md`.
No earlier failed/interrupted probe or task result was overwritten.
