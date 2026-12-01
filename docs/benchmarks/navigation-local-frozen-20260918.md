# Navigation local frozen condition — 2026-09-18

`navigation-local-frozen-v1` is the prospective VLN-CE-like self-evolution
condition: original selected episodes/goals and sensor/action budgets, the
explicitly frozen local converted assets/navmeshes, Habitat-Sim0.3.3, and a
frozen evaluator, native DSH source/modules/prompt and model pair.
`claim_scope=local_vln_ce_like`, **`official_equivalence=false`**. Scores describe
this named local condition. They do not claim original official asset/runtime
or leaderboard equivalence. Candidate comparisons must use the same condition.

Two separate records replace an unnecessary all-suite scheduling dependency:

1. The complete task inventory freezes original IDs, order, source annotations,
   counts, complete GOAT sequences and disjoint development/holdout scenes.
2. An execution-cohort receipt admits one complete original suite/split with its
   actual scene/protocol/evaluator and unchanged native/memory/isolation/model/
   hardware evidence. The first supported route is R2R/RxR; non-VLN suites keep
   their existing guard until their own execution path is admitted.

The first cohort is R2R dev16×2models=32trials, followed by selection8×2=16. Every
batch retains228plannedrows; G1 and other unready cohorts remain pending rather
than blocking those R2R rows. Holdout runtime readiness is not required to run
development; the held-out inventory and scene boundary are still frozen.
Full B0 completion is not claimed from this partial execution.

Use `freeze.freeze_inventory(...)`, then
`freeze.freeze_execution_cohort(...)`, and materialize with:

```bash
python playground/benchmark/navigation/habitat/baseline_batch.py \
  --manifest /new/private/inventory.private.json \
  --plan /frozen/suite-plan.json \
  --candidate /new/private/candidate.private.json \
  --runtime-index /new/private/runtime-index.private.json \
  --execution-cohort /new/private/execution-cohort.private.json \
  --scored --output /new/private/batch
```

The cohort condition declaration is:

```json
{
  "condition_id": "navigation-local-frozen-v1",
  "claim_scope": "local_vln_ce_like",
  "official_equivalence": false,
  "runtime_version": "0.3.3",
  "geometry_policy": "frozen_local_assets"
}
```

The receipt binds the inventory, candidate, runtime index, full original cohort,
exact model pair and condition digest. It references actual already obtained
native/memory/isolation/model/hardware/evaluator evidence, original per-unit
alignment evidence and effective runtime readback. Engine numeric representation
checks remain exact and evidence-bound. A condition label cannot waive wrong
axes, incorrect goals, mismatched sensors, leaked oracle fields or broken metrics.
The worker revalidates the currently executing row and existing deployment
identities before any model call. No extra old-version or texture-equivalence
campaign is required for the local claim.

The condition digest participates in trial IDs, and collectors preserve the
condition declaration. Earlier pilot and prompt-authoring records stay unscored;
changing a boolean does not import them into this new batch. Candidate and
holdout scores are generated only by subsequent admitted trials. The historical
full/official freeze route remains available and unchanged.

In the experiment workspace, `control/gate-transition-a1/README.md` contains the
complete receipt field mapping, reusable artifact locations and preparation
commands. The source change has29focused portable tests; these are validation of
the new scheduling/freeze rules, not evidence of a completed real cohort.
