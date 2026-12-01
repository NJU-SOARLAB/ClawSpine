# GOAT terminal metric reporting — 2026-09-18

The pinned GOAT task ends after the final `SUBTASK_STOP` without setting
`is_stop_called`. Its success measure can therefore report
`task_success=false` and `composite_success=true` after every original subgoal
succeeds. This is an upstream distinction, reproduced by our adapter; a late
`STOP` must not be injected to change the score.

The source audit executes the pinned `GoatTask._check_episode_is_active`,
`SubtaskStopAction.step` and `GoatSuccess.update_metric` methods on synthetic
two-subgoal fixtures. The upstream task source SHA-256 is
`ca2d0b17caa47e52bae133285fbeed5bed4e68080d4f3cff91473981fe01404e`; the measure
source SHA-256 is
`22cbd28d95a7fd47eb04cf327db58c2dbfd4852ac5b1a50f2c986f880557bf3f`.
The source revision is `Ram81/goat-bench` commit
`74c41d19d4a4c3608d1575b512087b5a529aee0e`.

The prospective [private evaluator](../../playground/benchmark/navigation/habitat/evaluator.py)
now preserves the historical `success` alias and exposes two explicit fields:

| Field | Meaning |
| --- | --- |
| `success` | Historical alias of upstream `task_success`; unchanged. |
| `upstream_task_success` | Explicit copy of that raw upstream field. |
| `composite_success` | All original subgoals succeeded; checked against the entire original ordered subgoal list. |

Missing or inconsistent `composite_success` fails closed in this new projection.
Completing the sequence and succeeding on every subgoal remain different facts.
Wall and primitive limits still apply. Failed and unattempted subgoals retain
their original denominator, and raw receipts remain immutable. Existing
`goalSuccess` aggregation retains its original alias until a new scoring
contract is explicitly selected and frozen.

Five synthetic transition/projection tests cover all-success terminal stop,
early `STOP`, a failed final subgoal, primitive exhaustion with missing planned
units, and inconsistent or absent composite fields. All 79 Habitat Python
component tests pass. These are portable checks, not simulator or task results.

The separate prospective reporting contract is
`control/habitat/native-goat-eqa-a2/prospective-goat-metric-contract-v2.json` in
the enclosing experiment root. It has not replaced any official protocol or
been selected for scored B0. Existing GOAT/EQA authoring payloads and the later
sealed shared-VLN payload retain their captured evaluator bytes. No model call
or GPU job was launched for this reporting change.
