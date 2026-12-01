# Shared navigation prompt development comparison — 2026-09-18

A fresh four-trial comparison on one original R2R development episode found a
tradeoff. P1 improved Qwen's goal outcome but substantially worsened DeepSeek's
route efficiency. P1 is retained as an unpromoted candidate; B0 is unchanged.
These are **unscored development measurements**, not formal B0 or population
performance. Official asset/runtime admission remains incomplete.

| Model | Prompt | Goal success | SPL | NE (m) | Path (m) | nDTW | Primitives | Known native tokens | Unknown usage requests |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Qwen3.8 Flash | B0 | 0 | 0 | 8.003 | 34.304 | 0.000332 | 489 | 5,818,810 | 1 |
| Qwen3.8 Flash | P1 | 1 | 0.342 | 2.918 | 15.128 | 0.101016 | 120 | 1,877,832 | 1 |
| DeepSeek V4.1 Flash | B0 | 1 | 1.000 | 1.154 | 4.600 | 0.914531 | 144 | 4,138,929 | 0 |
| DeepSeek V4.1 Flash | P1 | 1 | 0.205 | 1.257 | 25.251 | 0.006281 | 315 | 3,371,781 | 1 |

Both models received the same prompt per arm, through normal native DSH user
ingress. P1 changes one generic progress/recovery paragraph: recognize repeated
views, stop redundant scanning and choose progress from permitted observations.
There are no episode coordinates, reference actions or hidden answers in it.

Each arm used fresh instances and memory, the same original task, 600-second and
500-primitive limits, source/runtime/sensor/evaluator bindings, and one GPU with
two concurrent actors. Jobs52575/52576 ran in the same declared scheduler pool
and image. Actual per-job GPU model was not independently captured; future jobs
now record it. All four instances verified input/prompt/model identities and
released the simulator. Qwen B0 timed out; the other three stopped.

The preregistered mechanism criterion also failed: Qwen's final turn-only tail
was0 primitives for the fresh B0 control versus3 for P1. The earlier pilot's437
turn-only primitives did not recur. We do not substitute that earlier baseline
or waive the criterion after seeing the success change. DeepSeek's path/nDTW
regression is further reason against adoption from this one case.

The source, private evaluator receipts, full denominator, request metadata and
candidate decision are retained under experiment-root
`control/habitat/prompt-authoring-a1/`. All264 native requests and75 memory
requests were ingested idempotently. Known native usage is15,207,352 tokens;
known memory usage is212,476 tokens. Missing usage is unknown, not zero.
Formal B0 remains228 planned/228 not-run; no selection or holdout was inspected.

Next candidate work should test recovery only after confirmed lack of progress
while preserving instruction route constraints, across multiple preregistered
development cases. Neither this result nor a single higher success outcome
establishes a general prompt gain or an H/E recommendation.
