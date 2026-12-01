# RoboDojo recorded integration test — 2026-09-16

RoboDojo's optional benchmark infrastructure is correctly installed and the
recorded simulator smoke passed. Native DSH/ClawSpine autonomous task evaluation
is **not integrated or demonstrated by this run**. The policy holds the measured
joint positions; this is not a successful bowl-stacking episode.

## Measured result

| Check | Result |
| --- | --- |
| Source inventory | 42 canonical tasks / 54 configurations |
| Full asset verification | 15,365 files, pinned SHA-256 checks passed |
| Portable and recording tests | 15 passed |
| Official XPolicyLab WebSocket smoke | Passed; synthetic protocol fixture |
| Real simulator task | `stack_bowls`, seed 0, official layout 0 |
| Robot | Official `dual_x5`, two ARX X5 arms |
| Policy / model | Measured-joint-position hold / no model |
| Requested / executed controls | 100 / 100 |
| Measured physics duration | 4.000000189989805 seconds |
| Real cameras | Head, left wrist, right wrist; each 640 × 480 RGB |
| Recording | H.264 MP4, 1920 × 480, 101 frames, 25 fps, 4.04 seconds |
| Video validation | ffprobe frame count/rate/duration and full ffmpeg decode passed; preview inspected |
| Simulator / total runner wall time | 274.17 / 373.28 seconds |
| Frozen integration snapshot | Unchanged after execution |
| Cleanup | Owned container removed; policy server stopped |
| Task success | `null`; intentionally truncated integration smoke |
| Native DSH / G1 / learned policy / EE planner | Not exercised |

The video records the initial observation plus one observation after each
executed control call. The final observation occupies one additional video frame
interval, explaining the 4.04-second video for a 4.00-second physics span. There
is no temporal interpolation. Views run left to right: head, left wrist, right
wrist. Near-stationary arms are expected for this hold policy; all three bowls
remain unstacked.

## Evidence and frozen versions

- [Three-camera recording](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/sim-01/smoke-three-cameras.mp4)
- [Runner result](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/sim-01/run.json)
- [Simulator measurements](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/sim-01/sim-smoke.json)
- [Full resource preflight](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/sim-01/preflight.json)
- [Test log](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/portable-tests.log)
- [Experiment plan](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/experiment-plan.json)
- [Frozen file hashes](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/integration-manifest.json)
- [Post-run audit](/home/user/.local/state/clawspine/robodojo-20260916-recorded-smoke/postrun-audit.json)

The source and asset versions remain those of the
[initial integration](robodojo-20260915-report.md). The simulator image is
`sha256:d668a7fa9ff958028804388526f84e8f3e167bd59f228838154b192a49e3ae52`.
ClawSpine HEAD was `f5585c5dcef8bc2e1704f878b08b4adcd8a032d9`, with local
changes preserved; the integration directory was copied and hashed before
launch, and that snapshot was mounted read-only. Runtime source hashes are
included in the runner receipt. Existing camera-aperture/material-binding
warnings remain in the simulator log; the actual RGB views are usable.

This run adds opt-in `--record-video` support without changing the control
policy. It preserves raw camera PNGs, encoding logs and video metadata, and
fails the requested recording run if video verification fails. No commits or
pushes were performed.

## Reproduce

From `ClawSpine/playground`, with the documented image and external cache ready:

```bash
python3 tools/robodojo/run_smoke.py --sudo --steps 100 --record-video \
  --output /absolute/new-recorded-simulator-run
```

Host `ffmpeg` and `ffprobe` are required. Use a new directory for each run.
See the [integration guide](../../playground/tools/robodojo/README.md) for setup
and the separate requirements for evaluating learned policies.
