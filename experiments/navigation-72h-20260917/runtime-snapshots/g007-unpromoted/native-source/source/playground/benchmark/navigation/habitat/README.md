# Habitat native navigation integration

This is an implementation under admission, **not an admitted official scorer or
measured B0**. See the [dated implementation report](../../../../docs/benchmarks/navigation-habitat-20260918.md).

- `manifest.py` reads byte-hashed official annotations, preserves original
  language and all GOAT tasks, distinguishes category-scoped ObjectNav IDs, and
  deterministically selects strata using seed 20260918. A global canonical scene
  partition prevents holdout overlap across suites and HM3D version aliases.
  Outputs include private goals and must stay outside actor mounts. `public_goal`
  projects only the current instruction/category/question; multimodal GOAT
  refuses operation until its official goal sensor is connected.
- `backend.py` wraps a trusted real Habitat-Lab environment with a factual Unix
  socket interface. It checks episode identity, admits once, charges every
  primitive and all wall time, caches invocation results to prevent replay,
  rejects reset and oracle methods, and closes resources independently of the
  model. RGB-D and explicitly configured estimated local pose cross the public interface. True pose is never provided.
  A private admin socket controls admission and finalization; private traces
  retain raw official metrics. A worker shell timeout remains mandatory because
  a blocked simulator call cannot be interrupted by a Python timer.
- `plugin.mjs` registers `observe`, `navigation_status`, and `navigation_act` in
  **native DSH**. It attaches RGB with the native attachment service and stores
  exact 16-bit depth files with metric scale. It does not implement an LLM loop.
  Repeated invocation IDs recover the same action receipt; uncertain transport
  failures must not be retried with new IDs. Abort cancels the RPC wait, not a
  promise that motion stopped. The trusted worker owns independent stop/release.
- `evaluator.py` maps registered official Habitat metrics for VLN/ObjectNav/OVON
  and preserves planned, unrun, pre-admission and missing-metric outcomes. Raw
  official scores remain separate from the experiment's wall-time success gate.
  GOAT full-subgoal and EQA answer-accuracy projections are implemented, while their execution bridges remain blocked pending protocol admission.
- `freeze.py` rejects reduced counts, cross-suite scene leakage, missing dense
  VLN trajectories, unadmitted scenes, missing protocol/sensor/evaluator hashes,
  and missing native/model/memory/isolation receipts. It never shrinks a pool.
- `odometry.py` estimates episode-local camera transforms from RGB-D feature matches and PnP. It accepts no simulator pose or action command; tracking loss returns no pose. RGB/depth camera intrinsics remain separate when resolutions differ. `plugin.mjs` can feed calibrated observations to the native prefix-memory service; untracked frames are logged and skipped without invented motion.
- `sim_env.py` is a new trusted VLN adapter with pinned sensor/body/action settings, byte-verified private inputs, geodesic traces and official FastDTW integration. It is development code awaiting scheduled adapter/evaluator parity; it does not itself grant scoring admission.
- `native-smoke.mjs` uses the established native create/selectModel/prompt entry,
  both exact models, and wire accounting. Its scripted *instruction* asks the
  model to observe, turn, and stop. This proves an interface only; it does not
  evaluate an official navigation task or prompt gain.

Portable checks (no simulator/model computation):

```sh
python3 -m unittest discover -s playground/benchmark/navigation/habitat/tests -v
node --test playground/benchmark/navigation/habitat/plugin*.test.mjs
```

Private worker config for `backend.py --private-config ...` supplies
`registration_modules`, `config_loader` (`module:function`), `config_path`,
`contract`, `private_trace`, separate `public_socket` / `admin_socket`, and
`hard_wall_seconds`. The contract binds unit/episode/scene identity, suite,
protocol SHA256, exact actions, max_steps, wall_seconds, RGB/depth sensor keys,
and depth normalization/range. The official dataset config must select exactly
one prescribed episode. `NAVIGATION_SCHEDULER_JOB_ID` is required. Config includes
and dependencies must be covered by the enclosing sealed snapshot.

Deployment needs an actor filesystem boundary, not merely separate directories
under one UID. Do not give DSH the private task, evaluator, admin socket, dataset
mount or credentials for simulator administration. Current admission jobs use a
trusted research setup; they do **not** prove this isolation gate.

Remaining scored-run blockers: Habitat-Lab/official extension compatibility and
metric parity with the 0.3.3 simulator; original geometry equivalence; every
selected scene; full per-suite sensor/action config; real estimated RGB-D pose
and memory ingest; GOAT sequential image/description goals; EQA answering; native
actor filesystem isolation; binding restored dense R2R nDTW ground truth; final immutable freeze.
R2R and RxR have different cameras, agent dimensions, turn/sliding/action rules.
The sample R2R-like admission camera must never become a shared suite default.

2026-09-18 continuation: six suite contracts and27 source files are pinned;8 RxR units contain only optional timed-audio metadata NaNs. `manifest.runtime_episode` projects that optional metadata while retaining original records, IDs and the entire denominator. Strict runtime contract, sensor, evaluator source and scene-protocol bindings are now required at freeze. Scheduled job52492 rendered36 selected dev/selection VLN units with180 RGB-D frames and117/144 tracked motion frames; geometry equivalence and long-horizon tracking remain unadmitted. No holdout was loaded by this probe.


Current preflight additions (2026-09-18):

- `suite_env.py` and `goal_projection.py` implement ObjectNav/OVON viewpoint
  distance, full original GOAT sequences and original image-camera goal rendering,
  plus EQA answer actions. New `navigation_answer` and `SUBTASK_STOP` plumbing
  counts every primitive and only projects the current public goal. EQA's compact
  public answer options bind the complete vocabulary hash and original last-ID
  mapping; no correct answer is exposed. Execution remains preflight-only.
- GOAT/OVON's upstream RGB-only config versus this experiment's RGB-D requirement
  is an explicit pending freeze variation. EQA's source answer-token list versus
  upstream scalar scorer is a second explicit migration; strict default rejects it.
- `attestation.py` signs only public RGB-D/estimated-pose facts. The private
  `control/memory/socket_gateway.py` accepts authenticated observations and fixed
  instance identity, rejects actor filesystem/model/state inputs, and returns
  evidence image bytes through `memory-remote-plugin.mjs`. The minimal actor jail
  holds public runtime and scratch only; the simulator and detector remain outside.
- `native-integrated.mjs` drives normal native sessions for both exact models.
  New immutable scheduled attempts are required for every implementation change.
  Initial attempts failed before generation because native-addon shared-library
  closure was incomplete; these failures are retained. Full live admission pending.

Measured four-suite development bridge job52510 ran all four cases and released
all simulators; GOAT and OVON passed strict checks. ObjectNav/EQA showed vertical
position adjustments on the first turn, so their stationarity checks failed.
Original start poses are retained; no correction or threshold relaxation was applied.
GOAT exercised ten original subgoals and EQA ANSWER terminated with one counted
primitive. These are unscored authoring actions, not native task outcomes.


Latest live admission: job52523 independently passed both exact models' full jailed
memory-image chain after correcting the fixed embedding endpoint's20-item limit.
Its earlier24-item failures are retained; no crop or observation was discarded.
The ordinary goal-driven trial/batch implementation is documented in
[BASELINE_DRIVER.md](BASELINE_DRIVER.md) and remains unscored/runtime-unadmitted.
Job52528 matched the original0.3.3 wrapper on two ObjectNav/EQA development inputs,
including the initial vertical adjustments. Full migration/geometry/task gates
remain separate. Explicit float32 conversion proofs now replace impossible exact
host-float equality on a strict typed field allowlist, while retaining rawvalues.
