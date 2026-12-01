# Native fixed-denominator driver

This implementation has portable transport/lifecycle checks only. It has not
executed a scheduled native trial and does not admit B0. Existing integrated
admission traces remain separate evidence. No prompt gain is claimed.

`baseline_batch.py` materializes all 228 B0 slots (180 Habitat, 48 G1). It
preserves the original selected unit identity and full GOAT sequence. Missing
runtime inputs remain `not-run`; absent G1 identities remain explicitly pending
slots. The G1 worker is separate. A scored batch requires its frozen manifest
and admission before any Habitat trial can start. Holdout is deliberately not
supported by this B0 entry point.

`native-trial.mjs` dispatches the current original goal through ordinary native
DSH create/selectModel/user prompt, using the configured model's own tools.
It never issues navigation actions, answers, resets or reference routes. The
candidate instruction file is included verbatim in the first native user message;
its bytes/hash and presence in an actual generation request are recorded.
This is an explicit first-message prompt condition, not an implicit system-prompt
loading claim. Subsequent generations use native DSH history and compaction.

GOAT delivery implements the approved plan §9: only a newly active original goal
is sent as a neutral subsequent native user message. The current goal image is
returned by the public observation tool, with its original camera. One native
session, memory service and admitted wall clock survive the entire sequence.
Current-goal projection in tool output is retained. A detected skipped goal
message fails integrity; no missing subgoal is removed from the denominator.

`trial-worker.mjs` starts the measured jail, fixed-model gateway, private backend
and private memory service. The backend and memory process receive the same unit
identity and per-suite wall budget (600 seconds; 1800 for a complete GOAT sequence).
Startup has 120 seconds and cleanup 30 seconds. The scheduled job must provide
an independent shell/task cap and `NAVIGATION_JOB_DEADLINE`; the driver refuses
to start without enough time before that bound and the immutable experiment
deadline. Cancellation, backend finalization and process termination do not
depend on a model answer. A private final receipt is required to claim release.

`batch_worker.py` runs a deterministic shard inside a registered md-ak worker.
It retains all of its assigned slots, does not retry or pick a best attempt, and
leaves later slots unrun when the job cannot fit another complete lifecycle.
`collect()` merges explicit terminal receipts into the original full 228 rows;
duplicate/unknown receipts and authoring-to-score relabeling are rejected.

## Required inputs

All batch, unit, runtime and receipt files are private (mode 0600/directories
0700). Do not copy them into the actor jail or public dashboard.

- A full selected Habitat manifest, original suite plan and separately frozen
  G1 manifest. Scored mode revalidates `freeze.py`, including all protocol,
  scene, evaluator, original sequence and cross-suite separation gates.
- A candidate JSON with `candidate_id`, `models` equal to the exact two model
  IDs, `status`, and `files` entries `{role,path,sha256}` covering one prompt plus
  modules, source, evaluator and runtime. `sha256` is `manifest.digest()` of the
  object excluding that field. Scored mode requires all candidate `gates`:
  `native_memory_image_roundtrip`, `actor_filesystem_isolation`, `model_binding`,
  and `hardware_runtime_admission`.
- Candidate `deployment.files` binds the actual environment paths and SHA256s
  for `PUBLIC_NODE`, `PUBLIC_RUNTIME_TAR`, `PUBLIC_OVERLAY_TAR`, `HABITAT_PYTHON`
  and `MEMORY_PYTHON`. `deployment.source_trees` binds `INTEGRATED_SOURCE` and
  `MEMORY_SOURCE` as `{root,manifest:{path,sha256}}`. Each manifest contains the
  complete `files` mapping of relative path to SHA256 (store that manifest outside
  the tree itself). Source file additions/deletions also fail; Python bytecode
  is excluded. Bind dependency overlays and detector weights in candidate files.
- A runtime index `{units:{unit_id:{env_factory,env_config:{path,sha256},
  max_primitive_steps,scored_admitted}}}`. Only existing `sim_env:make_env` or `suite_env:make_env`
  is accepted. The environment JSON binds original prepared unit, protocol,
  geometry, navmesh, dataset and scene files; VLN additionally binds dense GT.
  Per-suite depth/answer/sequence policies remain explicit. The current
  `suite_env.py` preflight-only guard must not be bypassed or relabeled: it
  intentionally prevents scoring until reviewed runtime admission changes it.

The memory observation capacity is explicitly bound to the frozen primitive cap
plus one initial frame, and checked against the actual protocol before startup.
Repeated observation IDs remain idempotent in the memory gateway. The admission
probe's old 64-frame cap is not reused as a baseline memory limit.

Source trees and binary/prompt bindings are checked again after each trial.
Changed frozen inputs invalidate the receipt. A field named `passed` is never
manufactured by this driver from a scheduler status, model prose or tool call.
Task metrics remain inside the private backend/evaluator receipt.

## Entry points

Data preparation only, safe on the development host:

```sh
python3 baseline_batch.py --manifest PRIVATE_MANIFEST --plan SUITE_PLAN \
  --candidate PRIVATE_CANDIDATE --runtime-index PRIVATE_RUNTIME_INDEX \
  --output NEW_PRIVATE_BATCH_DIRECTORY
```

This defaults to `unscored_authoring`. `--scored --g1-manifest PRIVATE_G1_FREEZE`
does not bypass any admission. Publish immutable files to the namespaced NAS,
write the scheduler job registration, and use a bounded md-ak job from Wuying.
Only inside that job:

```sh
node native-trial.mjs PRIVATE_TRIAL_JSON NEW_PRIVATE_TRIAL_OUTPUT
python3 batch_worker.py --batch PRIVATE_BATCH_JSON --output NEW_PRIVATE_SHARD \
  --node PINNED_NODE --shard-index 0 --shard-count 1
```

`NAVIGATION_SCHEDULER_JOB_ID` and `NAVIGATION_JOB_DEADLINE` are mandatory. Existing
integrated-service environment variables (runtime tar paths, source roots,
Python paths and private key-file paths) remain required. Do not put credentials
in the candidate or public evidence. The gateway logs hashes/counts/usage, with
missing usage retained as unknown. It admits only this instance's exact model
with temperature 0, thinking disabled, auto tool choice and 8192 output tokens.
Memory generation remains bound independently by the fixed-model memory gateway.

Use a short, private worker-local output path (for example a namespaced directory
under `/tmp`) and preserve it to the job's namespaced NAS output in the enclosing
job's exit trap. Unix socket paths must be shorter than 108 bytes. Setup rejects
an overlong path before building the jail. The job's trap must retain failed
outputs as well as successful ones; never let an interrupted worker erase them.

Portable checks use synthetic inputs and local stub transports only:

```sh
python3 -m unittest discover -s tests -p test_baseline_batch.py -v
node --test native-trial.test.mjs
```

Remaining integration gates include a real worker lifecycle run for this entry,
GOAT native user-message ordering under actual tool latency, complete source and
dependency materialization, runtime/evaluator and scene admission, full memory
image admission, G1 freeze, then the scored B0 freeze. No job was launched by
the implementation task.


For future releases, `export_artifacts.py` publishes compact receipts and memory
usage for every shard before beginning private evidence archives. Reproducible
`node_modules` trees are omitted, and actor symlinks are never dereferenced.
The regression includes an archive failure after compact publication. This
export step does not grant score admission or turn scheduler completion into
task success.

## Prospective local execution cohorts

The named `navigation-local-frozen-v1` condition uses original selected tasks
with frozen local converted assets and Habitat-Sim0.3.3, explicitly
`official_equivalence=false`. Freeze the complete task inventory, then admit a
complete R2R/RxR suite/split through an execution-cohort receipt. Pass
`--execution-cohort FILE --scored` to `baseline_batch.py`. The complete228-row
ledger remains; only this cohort receives runnable configurations and other
cohorts/G1 stay pending. The worker rechecks each executing unit and the bound
condition. Earlier unscored receipts are never promoted. See the
[condition and preparation guide](../../../../docs/benchmarks/navigation-local-frozen-20260918.md).

The earlier full/official route described above still applies when no execution
cohort is supplied. Official asset/old-runtime equivalence, global G1 admission
and holdout runtime readiness are not prerequisites for this explicitly local
development cohort. Frozen local geometry, original goals, actual sensor/action
contracts, correct metrics, actor isolation and source/model identity remain
required.
