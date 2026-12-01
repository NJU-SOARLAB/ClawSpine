# Habitat adapter implementation — 2026-09-18

Run `navigation-20260917T183002Z`, independent captured foundation at base
`f5585c5dcef8bc2e1704f878b08b4adcd8a032d9` plus sealed source overlays. The
immutable deadline remains 2026-09-20 18:30:02 UTC. No scored navigation trials or
prompt gains are established by this implementation checkpoint.

The [Habitat integration](../../playground/benchmark/navigation/habitat/README.md)
adds official annotation compilation, fixed-denominator aggregation, a private
Habitat-Lab bridge, and ordinary native DSH navigation tools. It does not use the
outer GPT-6 developer as the actor. Both exact generation IDs remain
`qwen3.8-flash` and `deepseek-v4.1-flash`; no helper model is introduced.

Upstream VLN-CE config and metric source were captured at
`729d141b2ee10628061ada74dd3a5b9f70faeba5`. The [official metric implementation](https://github.com/jacobkrantz/VLN-CE/blob/729d141b2ee10628061ada74dd3a5b9f70faeba5/habitat_extensions/measures.py)
uses separate dense trajectory locations for nDTW. The minimal R2R archive's
sparse reference path is not substituted. The official 261,610,900-byte preprocessed archive was subsequently restored, ZIP-verified and hashed; its five dense ground-truth members are available for private episode binding. The [RxR configuration](https://github.com/jacobkrantz/VLN-CE/blob/729d141b2ee10628061ada74dd3a5b9f70faeba5/habitat_extensions/config/rxr_vlnce_english_task.yaml)
differs materially from R2R's camera, body, turning and sliding settings.
Runtime compatibility and official metric parity are pending; existing renderer
admission is Habitat-Sim 0.3.3 on actual NVIDIA L20Z hardware.

Private annotation drafts, hashes and aggregate-only summaries live under the
experiment root's `private/habitat/` and `control/habitat/`. Full GOAT subgoal
counts are preserved. Original source files contain category-scoped reused
ObjectNav episode IDs, so identities bind category and source row as well.
Holdout scenes and targets are not published in progress notes.

Evidence is the experiment-root `control/habitat/` directory and `control/jobs.json`:
job 52475 reached real RGB-D then failed on an unused probe wrapper API; job 52479
failed before provider requests because the staged native client's workspace
package dependency links were omitted. Both failures remain recorded. Subsequent
attempts use new sealed namespaces. The portable tests cover accounting,
idempotence, cancellation, depth bytes, private-field exclusion and freeze gates.
They are component tests, not navigation success.

Before B0, finish official suite configuration/evaluation compatibility, scene
and asset equivalence, dense ground truth, real estimated pose/memory ingestion,
GOAT/EQA adapters, native closed-loop admission and actor mount isolation. Keep
the preregistered 228 B0 and 456 maximum holdout units, including failures/unrun.

Earlier checkpoint: job52486 passed native DSH real RGB-D → model-selected turn → updated image → STOP/release for both exact models (four requests each, 141408 tokens total). Simulator calls now remain on the render-context owner thread. This admission instruction is not an official navigation task. All four owned jobs are terminal; three earlier failures are retained. The private draft contains 150 units and 212 subgoals (72 GOAT); all 60 VLN units have dense GT bindings. Eight RxR units retain non-finite source fields and remain blocked from scored freeze. Portable validation: 14 Python / 6 Node tests and documentation links passed.


Continuation at 2026-09-17 20:00 UTC: six suite protocol contracts are pinned from
27 upstream source files. R2R camera height is1.25m, while RxR uses0.88m plus
different image geometry, turning and sliding. Optional timed-audio metadata is
projected from8RxR units without modifying original records or any of150unit IDs;
42non-finite timestamp fields are retained privately, and212subgoals remain planned.

Scheduled job52492 measured all36selected dev/selection R2R/RxR inputs in27scene
and protocol groups on actual NVIDIA L20Z. All rendered, with no group/unit errors.
Of144motion frames,117tracked; tracked translation error median0.0171m,
p950.0562m, maximum0.1707m. All27tracking losses remain explicit. These short
scripted movements are authoring diagnostics, not native task scores or prompt gains.
The probe never loaded holdout. Geometry remains legacy OBJ-to-GLB conversion and
requires equivalence admission. Visual inspection of the retained development
frame confirms upright indoor geometry; it does not establish scene-wide correctness.

`sim_env.py` now prepares the trusted VLN runtime path, normalized suite depth,
private geodesic traces and official FastDTW metric computation. Live adapter
parity is still pending. The native plugin can ingest estimated pose and calibrated
RGB-D into prefix memory; exact-model real detector admission is separately scheduled.
Kernel Landlock was unavailable in the cluster, so actor isolation is being tested
with a new public-runtime chroot, unprivileged UID and removed capabilities.
All failed attempts are preserved in the experiment registry.


Additional scheduled evidence: job52497 passed both exact-model detector/prefix
memory conditions (12providerrequests/15541known tokens; first dependency failure
retained). Job52498 passed22chroot/UID/socket/nativeDSH-profile-bootstrap checks.
Neither proves the full jailed native model/body/memory chain. Job52501 executed
4primitives and clean release for each of2development VLN cases with actual
FastDTW/geodesic measures and correct distinct image sizes. Follow-up52503 PASSED explicitstage-file binding, loaded per-suite navmesh
settings assertions and exact2-case/4-step/stopped/metric-set acceptance. Actual
R2R body mesh1.5m/.1m and RxR.88m/.18m were verified. No scored B0 is claimed.
Full repository pnpm check passed; targeted Habitat30Python/10Node checks passed.


Next continuation: the geometry inventory privately binds all150 selected units,
71unique scenes and356files. Five selected units across three HM3D scenes match
original official archive bytes; a legacy path label alone was not proof that the
bytes had been reconverted. Remaining equivalence gaps stay explicit. Job52506
rendered all54 non-VLN development/selection units (162frames,38released groups),
completing the90-unit development/selection scene-render diagnostic population.
Neither renderer completion nor an existing file grants scored admission.

Job52510 exercised four suite adapters with4/4release and2/4strictpasses:
GOAT/OVON passed, while ObjectNav and EQA first-turn vertical adjustments failed
stationarity checks. Original starts remain unchanged. GOAT's ten original
subgoals were retained; EQA's source answer schema requires an explicitly frozen
migration before scoring. Direct model generation did not occur in these probes.

The native G1 launcher now uses a pinned direct DSH CLI instead of a package-manager
invocation that attempted to mutate sealed dependencies. Its zero-generation
bootstrap gate passed both profiles. Subsequent DeepSeek native G1 execution
closed the image/action/physical-feedback loop, but moved only0.0154m of its0.25m
interface target; it establishes transport/control evidence, not navigation success.
Qwen startup failed before generation in that attempt. Each model remains in the
planned denominator. Full Habitat jail+memory integration is separately scheduled;
its initial two attempts failed before model calls and remain retained.


2026-09-17 21:30 UTC checkpoint: preserved-prefix diagnostic52519 identified the
fixed embedding endpoint limit of20contents; the adapter had batched24. The new
20-item chunking preserves all items, order and per-instance caches. Job52521
recovered complete real two-frame memory prefixes for both exact models, each
with a returned image. Job52523 then passed the full jailed native chain for
both models: realRGBD, estimated-pose authentication, actualTURN_LEFT/STOP,
successful native memory-image result, matching imagehash in a subsequent actual
model request, and clean release. This closes that integration gate, not a task
score. All prior failed snapshots and requests remain preserved.

Pinned original Habitat-Lab0.3.3 loader/wrapper differential52528 passed both
ObjectNav/EQA development cases: all10positions, RGB/depth frames and geodesic
readings match exactly. It reproduces both first-turn vertical adjustments with
original starts unchanged. The earlier ObjectNav difference was the adapter's
missing original shortest-path/result cache; corrected with GOAT subgoal cache
invalidation. Typed IEEE754binary32 conversion proofs preserve raw observed
sensor values and bind actual engine binaries; no numeric epsilon was added to
make configurations pass. This remains a two-case scope with named sensor/answer
variations; it is not full cross-version, cross-scene or end-to-end task parity.

The [baseline driver](../../playground/benchmark/navigation/habitat/BASELINE_DRIVER.md)
now preserves180bound Habitat slots plus48pendingG1 identities (228total), refuses
scoring without full freezes, uses original native task ingress and sequential
GOAT user goals per the approved plan, and binds candidate prompts/sources/runtime.
It still needs scheduled authoring validation. No B0 or prompt gain exists.
