# Practical G1/Sonic local navigation — 2026-09-18

Ordinary local waypoints use a new controller configuration with 0.20 m stopped
position tolerance and 0.35 rad (20.05°) heading tolerance. This follows the user's
navigation-first instruction: stop spending standalone GPU probes on a 5 cm /
0.12 rad precision target. It does not change official benchmark success metrics,
Core authority, obstacle/fall checks or any earlier recorded verdict.

The experiment configuration is
[`sonic-practical-v1.json`](../../playground/benchmark/navigation/controllers/sonic-practical-v1.json):

| Parameter | Value | Meaning |
| --- | --- | --- |
| `minWalkSpeedMps` | 0.20 | Minimum nonzero local pose-servo walking speed; existing maximum remains 0.25 m/s |
| `stopDistanceM` | 0.10 | Begin the existing stop/drain inside this waypoint radius |
| `stopHeadingRad` | 0.20 | Heading threshold for beginning stop/drain, about 11.46° |
| `positionToleranceM` | 0.20 | Compare the actually stopped position after measured quiescence |
| `headingToleranceRad` | 0.35 | Compare the actually stopped heading after measured quiescence |

No predictive braking mechanism is introduced. The backend loads these values
once per worker; its description reports the actual `navigationParameters`,
`navigationTolerance` and `navigationConfigIdentity.sha256`. JSON values must be
finite and positive, approach thresholds cannot exceed stopped-pose tolerances,
heading bounds cannot exceed pi, and minimum walking speed cannot exceed 0.25 m/s.
Omitting the configuration preserves legacy defaults for other experiments.

The generic launcher accepts `--navigation-config FILE`, snapshots its bytes,
records its hash in launcher state and `unified-inputs.json`, and passes the same
file through Docker or process-backend mappings. The two navigation model profiles
copy the same versioned configuration and include it in their launcher arguments.
The caller continues to select `--controller sonic --sonic-model-dir ...` explicitly.
Direct `whole_body` velocity commands are unaffected.

The controller still waits for at least 0.5 simulation seconds of measured
quiescence before producing its stop receipt; Core release remains explicit.
Cancelled, timed-out and obstacle-failed actions cannot become successful merely
because their final pose falls within the new tolerances. A local motion receipt
does not claim the private navigation task is complete.

The latest available accuracy evidence is a set of **unscored authoring probes**
on a flat scene, one 43-DoF G1, the same released Sonic encoder/decoder/planner
weights, and a 60-second active command budget. Net displacement includes stopping
motion; it is not the integrated path length. All six fresh-body arms below
retained their original failed/cancelled outcomes under the old 0.05 m / 0.12 rad
gates. No new configuration result has been measured yet.

| Job / arm | Minimum speed / braking horizon | Net displacement | Stopped position error | Stopped heading error |
| --- | --- | --- | --- | --- |
| 52529 / min006 | 0.06 m/s / no predictive braking | 0.82566 m | 17.960 cm | 20.944° |
| 52529 / min020 | 0.20 m/s / no predictive braking | 1.03368 m | 6.018 cm | 0.339° |
| 52530 / proximity | 0.20 m/s / 0 s | 0.73728 m | 26.443 cm | 16.923° |
| 52530 / predictive | 0.20 m/s / 0.4 s | 1.09169 m | 9.233 cm | 9.396° |
| **52535 / fixed-initial proximity** | **0.20 m/s / 0 s** | **1.03972 m** | **4.553 cm** | **9.163°** |
| **52535 / fixed-initial predictive** | **0.20 m/s / 0.4 s** | **1.04115 m** | **4.603 cm** | **8.616°** |

52535 finished at 2026-09-17 22:13 UTC (September 18, 06:13 Shanghai). Its two arms
share an exactly equal measured initial state at physics sequence 800. The latest
position residuals meet even the former 5 cm bound; heading residuals exceed the
former 0.12 rad (6.88°) bound. The proximity arm was cancelled and the predictive
arm exhausted its wall budget, so neither is relabelled as a successful navigation
stop. None of the four braking-arm runs activated predictive braking; those data
do not demonstrate a benefit from adding it.

All six fresh-body arms reached at least 0.505 seconds of measured quiescence,
released Core resources and exited with code 0 without forced shutdown. Retained
samples show no fall: pelvis height stayed above 0.761 m, absolute roll below
4.27° and pitch below 9.60°. The latest navigation stop-to-release intervals were
10.123 and 7.155 wall seconds; stopping is finite, not instantaneous. Four separate
velocity cancellations also stopped and released.

The older Galileo admission (job 52489) ended about 0.189 m short of its 1 m goal;
that is separate from these later flat-scene pairs. The 0.826 m number above is
distance travelled, not an 0.826 m remaining error. The observed 26.4 cm earlier
arm means the latest 4.6 cm result must not be advertised as a general accuracy
guarantee across scenes, turns or starting states.

Exact retained evidence under the experiment root:

- `reports/g1-motion-pair-a1/paired-readback.json`
- `reports/g1-motion-braking-a1/braking-readback.json`
- `reports/g1-motion-braking-a2/braking-readback.json`
- `reports/g1-motion-braking-a2/initial-comparison.json`
- `control/g1/checkpoint-braking-current.json`
- Each arm's `physical/audit.jsonl`, `physical/events.jsonl` and `core/core-result.json`

Portable checks cover configuration validation, practical arrival/stopped-pose
decisions, cancellation and resource release invariants, unchanged direct whole
body behavior, and frozen launcher/profile mappings.

The one authorized combined task attempt, job 52573, ended on September 18 at
00:56:23 UTC before either native task or simulator started. Both exact model
profiles selected the practical configuration, but a fresh worker's Corepack
tried downloading pnpm 11.7.0 and the network request timed out during plugin
registration. It made zero model requests and provides no physical admission.
Both owned process groups cleaned up without forced DSH shutdown. The preceding
job 52558 failed earlier because its overlay omitted the configuration file;
that omission was corrected in 52573's immutable 128-file overlay. Both failed
attempts and their two-model denominators remain recorded separately.

The scheduled isolated launcher now has a file-only profile preparation option:
[`offline-profile.mjs`](../../scripts/rsi/offline-profile.mjs) links the seven
already verified native packages into a fresh DSH profile, checks the exact
Cordis tool version, preserves the two native default bundles, and records package
identities. Its caller must verify the immutable source publication first. This
does not download packages, inherit a prior DSH home, or change Core and weights.
The ordinary interactive launcher retains its package-manager path. Portable
resolution and mismatch tests pass; this repair has not yet run in a scheduled
native task. Continue with normal navigation task execution after deployment;
do not repeat the combined smoke or start a precision calibration campaign.

Retained receipts are `control/g1/practical-native-a1/terminal.json` and
`reports/g1-practical-native-a1/summary.json` under the experiment root. Freeze new
source/configuration identities before later scored runs, preserving previous
failures and versions.
