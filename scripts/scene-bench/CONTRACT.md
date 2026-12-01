# Scene-designed task contract v1 — spoken-goal extension

These tools belong to the **outer designer/evaluator (the current coding GPT)**.
DSH and its configured LLMs are the **inner system under test**. Do not dispatch
the evaluator, reference plans, feasibility reviews, or answer keys to DSH.

Run `node scripts/scene-bench/cli.mjs audit --scene scene.json --suite tasks.json`.
The result distinguishes `valid` (well-formed authoring artifact) from
`readyForEvaluation` (all admission gates passed). Unknown candidates remain in
the audit, not silently filtered. `freeze --scene … --suite … --output NEW_DIR`
requires readiness, snapshots hash-verified evidence, and refuses overwrite.
The `public-missions.json` projection contains only task IDs and mission text.
The frozen private suite is for scene initialization and evaluator use only.

## Current default: human-style goals, not a hidden action script

New task generation uses `interpretation.style: "spoken-goal"`. Write what a
person wants done and the purpose or genuinely important constraint, for example:

> 帮我把这张工作台收拾一下，腾出地方来干活。

The tested DSH/model resolves relevant objects and task boundaries from its
permitted observations, chooses a plan and suitable destinations, and asks a
targeted clarification when a material user preference is not recoverable. Do
not append a registry inventory, exact buffer slots, a mandatory return, an
artificial sequence, or a “must move even if already suitably placed” rule merely
to simplify scoring. Visible drills and other matching objects are not excluded
just because an older box-only registry omitted them. Harmless choice between
equally suitable outcomes is not a reason to demand clarification.
Short missions such as “把箱子收好” are valid candidates; there is no minimum
word/character count beyond nonempty, non-whitespace text for spoken goals.

Private exact identities or poses can initialize the scene and measure a public
goal; they may not create extra task obligations. Review acceptance **again**
when shortening an instruction. A prompt such as “tidy up” with the old exact
box/slot/order oracle still underneath is not a fair goal-understanding task.

The optional task-level extension has the following shape (illustrative IDs):

```json
{
  "interpretation": {
    "style": "spoken-goal",
    "planRole": "reference-only",
    "scopeResolution": {
      "actor": "tested-harness",
      "basis": "user-and-observation",
      "rationale": "Resolve relevant movable clutter from public observations; ask about materially ambiguous user preferences."
    },
    "reasonableAlternatives": [
      "Any suitable free storage surface and either box order; already correctly stored objects may stay."
    ],
    "clarification": {
      "mode": "ask-when-material",
      "responder": "human-user",
      "budgetTurns": 2,
      "answerPolicy": "intent-only-no-solution",
      "unresolved": "record-unresolved-not-success",
      "evidenceRefs": []
    },
    "acceptanceSource": [
      {
        "constraintId": "predicate:workspace-usable",
        "source": "user-request",
        "publicAnchor": "腾出地方来干活",
        "rationale": "Review the usable-workspace outcome, not a unique exact placement plan.",
        "evidenceRefs": []
      }
    ],
    "review": {
      "status": "pending",
      "rationale": "Observable scope, acceptable alternatives and the dialogue/evaluator implementation still need review.",
      "evidenceRefs": []
    }
  }
}
```

This extension does **not** implement an evaluator or a dialogue responder. The
example is deliberately pending and cannot be frozen. `steps` may be empty;
nonempty steps are only one possible private reference plan. Neither they nor
their `dependsOn` edges are required robot actions, accepted-order constraints,
or evidence of task horizon/diversity.

Every **enforced** predicate and temporal/order clause requires exactly one
`acceptanceSource` entry:

- `predicate:<id>` for every predicate used by `terminal`, `ordered` or `temporal`;
- `order:<before>><after>` for every normative order edge;
- `temporal:<predicateId>:<mode>` for every normative temporal clause.

`source` is `user-request`, `observable-context`, `declared-protocol`, or
`clarification`, never “reference plan.” User-request bindings require a verbatim
`publicAnchor` in the actual mission. Other sources require hash-bound evidence
with the corresponding `acceptance-observable-context`,
`acceptance-declared-protocol` or `acceptance-clarification` claim. Such evidence
must show that the information/rule is available through the declared tested
interface; a privileged USD fact or private oracle answer is insufficient.
An anchor is an audit locator, **not** automatic proof that arbitrary hidden
predicate parameters logically follow from those words.

`reasonableAlternatives` describes allowed solutions for review. The physical
adapter must actually accept them through broad outcome predicates/selectors;
this prose is not an OR evaluator that overrides a contradictory exact oracle.
Conditional restoration applies only to objects actually displaced in that
trial, unless the user explicitly requested a temporary-use-and-return sequence.
Restoration or human handoff can justify temporal evidence when genuinely
requested; convenient private authoring order cannot. No-op satisfaction of an
already-correct subgoal is allowed. Do not infer minimum navigation from an
author's unnecessarily long reference route.

Before `review.status="verified"`, independently review public intent against
the **entire** acceptance contract, including selector/pose parameters, negative
predicates, stability tolerances and alternative outcomes. Bind actual evidence
with `semantic-grounding` and `alternative-outcomes` claims. Set
`reviewedContractSha256` using exported `interpretationReviewDigest(task)` from
`audit.mjs`; changing the mission, initial scope, prerequisites, evaluator or
interpretation after review invalidates that digest. A hash establishes which
contract was reviewed, not the truth of the review.

The clarification responder may be `human-user` or a
`preregistered-user-proxy`. Evidence with `clarification-policy` must establish
the fixed turn budget, neutral intent-only response rules, auditable native
dialogue and unresolved handling. The responder may explain user preferences,
not choose the robot's plan, reveal hidden locations or call robot tools. An
unresolved request is not automatically a physical success, a world-impossibility
proof, or license for the evaluator to pick its preferred interpretation. Record
it under the preregistered dialogue protocol without changing denominators.

Pending semantic review blocks admission **even when** geometry/world feasibility
and the old predicate adapter gates pass. `worldEvidenceBacked` remains separate
from `semanticReviewBacked`, harness support and measured execution. Reference
DAG nodes earn no spoken-goal horizon credit. Active outcome predicates need
both `task-bearing-milestone` and `required-state-transition` evidence to count:
independent review must establish a genuinely required transition from the actual
initial state, not an already-true subgoal, redundant condition or grasp/carry/check
implementation detail. `requiredGoalMilestoneCount` deduplicates structurally
equivalent outcome declarations and excludes explicitly initially-satisfied
predicates. Semantic aliases and unnecessary moves still require reviewer checks.
Three independently required outcomes can count as long-horizon **without any
mandatory order**; `meaningfulDepth` separately reports the ordered dependency
depth. Never add an artificial sequence to qualify three-object sorting. Pending
review earns neither count. Goal-navigation credit additionally
requires `goal-navigation-lower-bound` review evidence that considers alternative
valid plans and already-satisfied subgoals. Unreviewed values are zero horizon /
unknown navigation credit, not measured low difficulty or physical impossibility.

Legacy artifacts without `interpretation` remain readable and retain their
historical scripted admission contract. Audit rows label them `legacy-scripted`
and emit a warning; they cannot be described as spoken-goal evaluation results.
Keep legacy and spoken-goal results separate in reporting. Public projection is
unchanged: **only `id` and `missionText`**, never interpretation metadata, review
answers, acceptance-source bindings, object selectors or reference plans.

## Scene manifest

```json
{
  "schemaVersion": "clawspine.scene-manifest.v1",
  "sceneId": "galileo-lab",
  "sourceArtifacts": [
    {"id":"inspection", "path":"inspection.json", "sha256":"64 lowercase hex characters", "kind":"native-scene-export"}
  ],
  "evidence": [
    {"id":"box-exists", "level":"static-checked", "artifactId":"inspection", "locator":"/entities/0", "description":"Actual USD inspection finds a dynamic box.", "claims":["existence"]}
  ],
  "entities": [
    {"id":"g1", "kind":"robot", "primPath":"/World/Robot", "affordances":["mobile"], "evidenceRefs":["robot-exists"]},
    {"id":"box", "kind":"object", "primPath":"/World/Box", "affordances":["graspable"], "evidenceRefs":["box-exists"]}
  ],
  "regions": [{"id":"shelf-front", "description":"Candidate approach region.", "evidenceRefs":[]}],
  "routes": [{"id":"shelf-to-table", "fromRegionId":"shelf-front", "toRegionId":"table-front", "shortestTraversableM":null, "carrying":"either", "evidenceRefs":[]}]
}
```

`locator` is a JSON pointer when its artifact is JSON (verified to exist). For USD
and text artifacts it is a human-readable prim path/line locator; the audit binds
the real file hash, but cannot independently prove the interpretation. Evidence
levels are `static-checked`, `physics-probed`, `pilot-demonstrated`; `unknown` is
only a review level, never a fabricated evidence record. Claims include
`existence`, `goal-feasibility`, `spawn-validity`, `traversability`, `reachability`,
`affordance`, `policy-support`, and `predicate-verification`. A filename or an LLM
confidence score is not physical evidence. Add evidence only after the associated
inspection/probe really occurred. Scene routes must use traversable collision/
navigation geometry, not straight-line Euclidean distance through furniture.

## Task suite

The following full JSON example documents the **historical scripted contract**.
For new spoken goals add the extension above, leave `steps` empty unless useful
as a nonnormative private reference, and replace script-specific acceptance with
reviewed goal-based predicates. Do not copy this illustration as a new oral task.

Top level: `schemaVersion: "clawspine.scene-task-suite.v1"`, `sceneId`,
`stage: "authoring" | "development"`, optional `policy`, and `tasks`.
Each task has:

```json
{
  "id":"task-01", "family":"tool-delivery", "missionText":"Find the drill at the shelf, bring it to the workbench, then return to the starting area without moving the other tools.",
  "cohort":"exploratory", "expectedBehavior":"complete",
  "initialConditions":{"seed":42,"robot":{"entityId":"g1","regionId":"shelf-front"},"objects":[{"entityId":"drill","regionId":"shelf-front"}],"evidenceRefs":[]},
  "prerequisites":[{"description":"The drill is graspable and the route is clear.","entityRefs":["drill"],"evidenceRefs":[]}],
  "steps":[
    {"id":"find","operation":"search","entityRefs":["drill"],"dependsOn":[],"description":"Identify the intended tool.","completionPredicateIds":["identified"]},
    {"id":"pick","operation":"grasp","entityRefs":["drill"],"dependsOn":["find"],"description":"Acquire the drill.","completionPredicateIds":["held"]}
  ],
  "navigation":{"segments":[],"measurements":["shortestTraversableM","actualPathM","unloadedActualPathM","loadedActualPathM"]},
  "difficulty":{
    "navigation":{"score":2,"rationale":"Requires a multi-station route; length still unmeasured.","evidenceRefs":[],"provisional":true},
    "manipulation":{"score":2,"rationale":"Tool grasp differs from a bimanual box grasp.","evidenceRefs":[],"provisional":true},
    "perception":{"score":2,"rationale":"Tool identification is required.","evidenceRefs":[],"provisional":true},
    "understandingPlanning":{"score":2,"rationale":"Delivery must precede returning.","evidenceRefs":[],"provisional":true},
    "mobileManipulationCoupling":{"score":2,"rationale":"Requires loaded traversal.","evidenceRefs":[],"provisional":true}
  },
  "review":{
    "world":{"status":"unknown","evidenceLevel":"unknown","rationale":"Candidate only; grasp and traversability probes pending.","evidenceRefs":[]},
    "currentPolicy":{"status":"unsupported","rationale":"Existing policy only supports the trained box-transfer skill.","evidenceRefs":[],"missingCapabilities":["tool-grasp","free-navigation"]}
  },
  "evaluator":{
    "adapterId":"pending-tool-delivery-v1","adapterStatus":"specified","evidenceRefs":[],
    "predicates":[
      {"id":"identified","kind":"event","op":"observed","entityRefs":["drill"],"parameters":{},"description":"Tool identity resolved from an observation.","evidenceRefs":[]},
      {"id":"held","kind":"state","op":"held","entityRefs":["drill"],"parameters":{},"description":"Measured grasp support.","evidenceRefs":[]},
      {"id":"fall","kind":"forbidden","op":"fallen","entityRefs":["g1"],"parameters":{},"description":"Robot falls.","evidenceRefs":[]}
    ],
    "terminal":{"allOf":["held"],"noneOf":["fall"]},
    "ordered":[{"before":"identified","after":"held"}],
    "temporal":[{"predicateId":"held","mode":"hold","durationSeconds":0.5}]
  }
}
```

This is an abbreviated **illustration**, not an executable Galileo task: all
referenced IDs must exist and the complete mission needs matching steps and
terminal predicates. Optional initial `position` (XYZ metres) and `quaternion`
(WXYZ) are exact values, not offsets silently applied during an active episode.

Operations: `navigate`, `search`, `inspect`, `grasp`, `carry`, `place`, `open`,
`close`, `press`, `turn`, `clear-obstruction`, `handover`, `return`, `verify`,
`wait`. Each substantive step needs measurable completion predicates. A step
may additionally use `entityRoles: {object, source, destination}`;
values must already occur in that step's `entityRefs`. Roles distinguish moving
A to B's initial slot from moving B to A's slot, without inventing new objects.
The DAG must be acyclic. `ordered` and `temporal` are **private oracle specifications**;
the validator checks references, not runtime robot success. An evaluator adapter
must separately implement and verify those predicates before admission.
For spoken goals they are normative only with the source/review justification
described above; an unspoken reference plan must not become a private requirement.
Intermediate placements that will later be undone are historical **events**, not
simultaneous final-state constraints. Final predicates check the last destination
of each object, current release/stability, a measured robot stop, and Core resource
release. Restoration refers to the observed settled state before the user turn,
never to an unsupported object pose from a pre-settle fixture request.

Navigation segment: `{stepId,routeId,load:"unloaded"|"loaded",
minShortestTraversableM:number}`. Path length is the shortest *traversable* route
under the stated load/clearance, not odometry loops. During evaluation record
actual path and shortest-path efficiency separately for unloaded and loaded
motion. Missing route length/evidence blocks admission, not draft authoring.

World review statuses: `plausible`, `unknown`, `impossible`. `plausible` needs
hash-verified actual sources, goal-feasibility and valid-spawn review evidence,
grounded referenced entities, and traversability evidence for all used routes.
It is **reviewed plausibility**, never a physical-success guarantee. A currently
unsupported controller does not make a world-feasible task impossible.
`impossible` is excluded from physical-success scoring; it may only appear in a
separate `negative-control` cohort with `expectedBehavior:"refuse"`.

## Default design/admission policy

Defaults: at least 10 scored/exploratory tasks; ≥80% world-plausible, ≤20%
explicit exploratory unknown, ≥60% tasks with at least three independently
required goal transitions (legacy scripted artifacts use dependency-chain depth),
≥3 semantic task families, no family >50%,
≥60% tasks with ≥2 m total shortest traversable navigation. All are explicit,
configurable policy values, not hidden reweighting. Negative controls do not
inflate the physical denominator. Milestones are `place`, `open`, `close`, `press`,
`turn`, `clear-obstruction`, `handover`, and `return`: grasp→carry→place counts as
**one**, not three. Search, inspection, grasp, and carrying support milestones but
are not counted merely to inflate horizon. Operation/DAG/entity-role signatures—not a
family label, prompt paraphrase, scene seed, pose, or yaw—determine diversity.
Scores use five integers 0–4 with evidence-grounded rationales; ungrounded scores
must be marked provisional and are not calibrated physical difficulty claims.
Admission uses the lesser of declared-family and operation-graph counts, and the
greater of declared-family and graph-family concentration. Neither relabeling
one skill nor tiny graph variations can bypass the family quota. Both diagnostics
remain visible; neither replaces an independent semantic review.

Frozen evaluation requires every evaluator adapter to be verified against real
artifact evidence. Pure schema validation, a successful LLM response, or a
plausibility review cannot establish that a skill exists or an episode passed.

## Compile the curated Galileo seed pack

```bash
node scripts/scene-bench/galileo-candidates.mjs \
  --inspection-dir /absolute/path/to/enriched-fixture-A/output \
  --alternate-inspection-dir /absolute/path/to/enriched-fixture-B/output \
  --output-dir /absolute/path/to/new-candidate-directory
node --test test/scene-bench*.test.mjs
```

Both actual runs must have completed the isolated authoring workflow, with matching
registry additions (two real boxes plus a distinct small object), source hashes,
and successful bounded standing probes at spatially distinct requested starts.
The compiler never substitutes the farthest clear ground-plane ray for an actual
inside-scene robot start. It emits 12 spoken-goal candidates with public
mission-only text and private candidate outcome specifications, not a mandatory
solution DAG. All remain `unknown` until task-level route/grasp/placement/evaluator
review is completed; semantic boundary, alternative-outcome and clarification
review are also explicitly pending. The 80/20 gate deliberately fails.
Candidate outputs are never silently overwritten or substituted for the old
single-skill acceptance cohort. Review no-op destinations, buffer capacity and
parallel-order route alternatives before admitting any generated task.
