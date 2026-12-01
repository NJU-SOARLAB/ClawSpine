# Task artifacts and validation

In this repository the maintained machine contract is
[scripts/scene-bench/CONTRACT.md](../../../scripts/scene-bench/CONTRACT.md).
Read it before producing JSON; do not invent fields based on prose examples.
The helpers are project tools, not tools belonging to the robot under test.
Resolve the installed skill symlink to find the checkout. If using this skill in
another project, keep the workflow and rubric but select that project's actual
scene / evaluator adapter; do not pretend the ClawSpine paths exist there.

## Artifacts

- Scene manifest: actual source hashes; object and region IDs; physical evidence;
  reviewed affordances; routes with explicit unknown length / clearance where
  unmeasured. Each evidence locator must identify the claim's real source.
- Private task suite: spoken human goal; initial state; goal-bound acceptance;
  nonbinding example plans; navigation requirements; five-dimensional difficulty;
  separate world / current-policy review; evaluator predicates and temporal
  conditions; scored / exploratory / negative-control cohort.
- Review report: every task, missing evidence, missing skill coverage, duplicate
  family signatures, long-horizon proportion, navigation coverage and exceptions.
- Frozen bundle, only when ready: immutable task and scene snapshots, source
  evidence and hashes, public mission projection, private oracle / initialization
  inputs. A freeze tool is not a robot runner.

`stage=authoring` candidates may contain uncertainties. `valid=true` only means
the task pack is internally well formed. `readyForEvaluation` is a separate
admission decision, and neither is a measured robot outcome.
An unresolved desired cabinet / work point belongs in a separate candidate brief
or proposal metadata until inspected; it is not a grounded scene entity. Do not
manufacture `primPath` values to make a prospective design schema-valid.

From the ClawSpine checkout:

```bash
node scripts/scene-bench/cli.mjs audit --scene /absolute/scene.json --suite /absolute/tasks.json
node scripts/scene-bench/cli.mjs freeze --scene /absolute/scene.json --suite /absolute/tasks.json --output /absolute/new-freeze-directory
```

For a worked Galileo seed pack with two actually inspected boxes, one small
object and two standing-probed start configurations:

```bash
node scripts/scene-bench/galileo-candidates.mjs --inspection-dir /absolute/enriched-a/output --alternate-inspection-dir /absolute/enriched-b/output --output-dir /absolute/new-candidate-directory
```

This compiles twelve curated spoken-goal **candidates**, not an arbitrary-count
generator or twelve certified feasible tasks. They deliberately remain unknown
until route, grasp, free-slot and evaluator evidence exists; the normal 80/20
admission target is not relaxed. Use the skill's design/review process to author
additional task structures; do not merely replicate these templates under new
names. An exact initial standing probe is useful but does not establish routes
between those starts or a navigation skill.

Keep all cases in an audit, including failures and unknowns. Freeze is expected
to refuse an unready pack. Do not lower the family / plausibility / navigation
targets just to make the tool return success, and do not label an evaluator
`verified` because its proposed predicates sound reasonable. Verification needs
an implemented adapter tested on real positive and negative evidence.

For pilot, training and held-out splits, separate canonical task templates and
scene / object / start combinations, not just paraphrases or seeds. Record which
examples were used to change prompts, code or policy. Do not call a repeatedly
debugged task held-out. Preserve task defects and changes as new revisions.

## Mission quality

Write what a person would actually say to a helpful robot, usually one or two
sentences. Do not compress a test checklist into prose. The tested model should
infer the relevant objects, reasonable scope and useful sequence from the goal
and permitted observations. It should ask only about unresolved choices that
materially affect the user's purpose, not routine planning decisions.

For example, after confirming the actual objects / supports exist:

> 帮我把两个小箱子在货架上收好。碍事的东西可以先挪开，弄完记得归位。

The robot decides which items interfere, which box to handle first and where it
can safely place things. The can need not move, and an already well-placed box
may remain untouched. Restoration applies only to actual temporary moves. The
task is not secretly “move can → move both boxes → return can → return robot.”

Other natural forms include “帮我把工作台腾出点地方，等会儿要用。” or
“把这两个小箱子换个位置。” If “这两个” is materially ambiguous in the
actual view and dialogue, allow a short clarification; do not inject a hidden
asset-ID whitelist or an exhaustive object-definition preamble as the solution.

## Public goal versus private acceptance

For spoken tasks use the maintained contract's `interpretation` metadata. Record
that scope resolution belongs to the tested harness and any private DAG is
reference-only. Every active predicate/order/temporal constraint must have a
semantic source: the user request, observable context, recorded clarification or
an explicitly shared benchmark protocol. Pending grounding must block freezing.

- A reference method is one possible solution, not a mandatory trajectory. Do
  not mark the old release/waypoint/order predicates required after shortening
  their instruction; removing them from view does not make them fair.
- Accept multiple reasonable destinations, object selections and operation
  orders where the goal permits them. Do not silently require one table triangle,
  exact restoration pose, special buffer, movement of every item, or return to
  the robot's initial pose. “回来” needs an established dialogue reference.
- A worktable-clearing goal may include the observed drill and other relevant
  clutter, not only the author's two newly registered objects. Determine context
  and affordances from permitted observations; resolve uncertain scope openly.
- “收好” should not punish leaving something already in a suitable place. It
  should not force pointless relocation solely to increase action counts.
- Necessary lifecycle/safety conditions may be part of a declared shared robot
  protocol; they need not be recited after every oral instruction. They cannot
  justify unrelated aesthetic, routing or object-order preferences.
- Record a bounded clarification policy and actual questions/replies through
  native user dialogue. Clarification is not automatically a failure; neither is
  it completion. Simulated-user replies clarify preferences, not reference plans,
  hidden poses or tool calls. Without a permitted responder, unresolved intent
  stays unresolved rather than being answered by the evaluator invisibly.

Independent review should consider at least one alternative valid solution and
one genuinely invalid outcome. A reviewer finding a different reasonable plan
is not evidence of a bad task. A hidden criterion that would reject that valid
plan is an evaluator defect. Do not preserve old family/horizon scores merely
because the previous scripted task had more compulsory steps.

A user-requested temporary-relocation task must verify the intermediate state
and restoration, not just final positions; optional relocation must not be made
mandatory. A sorting task needs actual items and a meaningful goal-derived rule,
not an undisclosed author partition. A conditional task must define visible trigger
conditions and branch-specific success predicates. A user-interruption task
needs an explicit event schedule and ingress policy, separate from accidental
outer-developer coaching. A clarification task needs a documented response
protocol rather than an evaluator secretly deciding what the user intended.
