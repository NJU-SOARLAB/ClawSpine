---
name: design-scene-tasks
description: Design and review diverse, scene-grounded robotics benchmark tasks from Isaac Sim, Arena or OmniGibson environments, including navigation, manipulation and long-horizon instructions. Use for task generation, scene authoring, difficulty grading and feasibility review; not for acting as the robot's runtime Mission Agent.
---

# Design scene-grounded robot tasks

Act as the **outer task designer / evaluator**, not as the embodied model under
test. In ClawSpine the outer GPT-6 coding assistant prepares experiments and edits
software; DSH + DeepSeek or the configured alternative is the tested harness.
This skill produces reviewable task specifications and evidence, not invented
robot successes or a replacement robot agent.

Scenes are data (objects, geometry and state), not scene-specific robot agents.
Use the same tested navigation/manipulation interfaces when changing scenes.
Keep task predicates in the outer orchestrator; a backend's measured command
completion or resource release is not goal success. Simulator-specific adapters
may expose the common interface, but do not silently replace G1 or actuate scene
fixture joints directly to impersonate a robot skill.

## Choose scope and inspect evidence

Preserve the chosen scene and embodiment. Identify their pinned versions, units,
coordinate conventions, available sensors, current skills, and allowed authoring
operations. Read the relevant workspace rules. Ask only if a missing choice would
change the intended benchmark or require new authority.

For scene operations read [scene-authoring.md](references/scene-authoring.md).
For grading and review read
[difficulty-and-feasibility.md](references/difficulty-and-feasibility.md).
For machine-readable output, validation and handoff read
[task-contract.md](references/task-contract.md).

Start with actual scene data: inspect multiple rendered viewpoints and the
composed object hierarchy, physical bodies, colliders, articulations, poses,
support surfaces and candidate navigation corridors. Record source hashes and
precise evidence locations. Names and visible meshes are hypotheses, not proof
of graspability, openability or traversability. Keep unknown affordances unknown.
Do not equate a background AABB, ray or straight-line distance with a room's
walkable area or a shortest navigable path.

Use isolated authoring instances to move cameras, try robot starts, place eligible
objects and run bounded physics / clearance probes. Save the request and actual
result for each revision. Do not modify a live admitted evaluation episode or
the original assets. Scene mutation permission does not authorize real hardware
control, account access, license acceptance, or unrelated simulator replacement.

## Design meaningful variation

Start with a plausible human purpose in this scene, not a reference action
sequence to translate into an instruction. Then identify the goal's necessary
state changes and possible dependencies. Separate these axes:
task family, skill family, navigation topology, object distribution, and language
realization. Rewording or changing a seed does not create a new family. Multiple
families may reuse pick-and-place, but must not be advertised as multiple learned
motor skills.

Default to **human spoken goals**, usually one or two ordinary sentences. State
what the user wants and enough everyday context to make sense of it, not how the
robot must execute it. Do not prepend an inventory, define persistent near/far
labels, enumerate allowed objects, specify a buffer/route, or append universal
no-op / return / release / scoring rules. A human may naturally specify an order
or exception; preserve that when it actually belongs to their request.

The tested model/harness must inspect, resolve task boundaries, choose objects
and destinations, plan its own sequence, and ask a focused question when a
material ambiguity cannot reasonably be resolved from context. Do not demand
clarification for harmless choices of place or action order. A short request can
require many actions; length and procedural detail are not difficulty.

Private plans are **nonbinding examples**, not secret instructions. Accept
reasonable alternative methods and final arrangements that fulfill the spoken
goal. Already-correct items may stay put. Temporary relocation/restoration is
conditional unless the user actually requests it; do not force the soup can to
move just because a reference plan used it. Do not silently replace an unavailable
goal with the old brown-box transfer. Review the public/private semantic contract
in [task-contract.md](references/task-contract.md) before generating or scoring.

Unless the user specifies otherwise, propose these configurable design targets:

- At least 80% world-reviewed plausible tasks; at most 20% explicitly uncertain
  exploratory tasks. This is a review target, not an 80% robot-success promise.
- At least 60% meaningful long-horizon tasks when supported by actual goal
  demands. A private reference DAG's length does not earn this quota; leave
  coverage unconfirmed rather than insert unnecessary actions into the mission.
- Several operation / dependency families, with no single canonical family
  dominating the suite. Set exact coverage before choosing test outcomes.
- Mobile manipulation tasks include a real approach / transport requirement.
  Report empty-handed and loaded paths separately; no circling to pad distance.

Generate candidate diversity beyond current policy coverage when requested.
Record missing skills rather than making tasks easier to match an existing
checkpoint. A task can be physically plausible and unsupported by today's robot
policy. Such a task is a roadmap / capability-gap case, not a demonstrated success.
If some entities are unresolved, preserve the requested number and coverage as
candidate briefs with explicit unresolved slots, separate from the grounded JSON
suite. Do not invent a prim path to satisfy a schema, or silently reduce a request
for ten tasks to three. Fill the grounded subset using actual supported objects;
report the remaining design / evidence work without certifying the whole pack.

## Review before admission

Use the five-dimensional rubric and two separate reviews: world feasibility and
current harness support. Every score needs a reason and evidence; unmeasured
scores are provisional. Review object existence, reachable manipulation poses,
loaded clearance, support / containment, articulation limits, initial-state
consistency, sequence dependencies, irreversible steps, physical budgets and
observable success / failure predicates.

Give a second reviewer the candidate, raw scene evidence and rubric, not the
desired verdict. Have them find contradictions, inaccessible targets, missing
affordances, material ambiguities, unearned difficulty, repeated families and
information leaks. They must also find hidden requirements in the evaluator:
each required target, order or constraint must follow from the user request,
observable context, recorded clarification or a declared shared protocol, not
the author's preferred solution. Revise or label uncertainty; retain review history. A review
by another language model is not an independent physical execution test.

Known impossible tasks are excluded from physical-completion scoring, or placed
in a separate negative-control cohort with explicit expected refusal /
clarification. Unknown feasibility is not the same as known impossibility.
Never remove a failed task after seeing the scored result. Any later discovered
task defect is reported with the original denominator and a separate adjudicated
analysis under the preregistered policy.

## Freeze and dispatch

Run structural, cross-reference, diversity and evidence validation. Resolve the
remaining admission blockers, or deliver an explicitly marked candidate pack.
Do not claim a generated JSON file or a successful static audit is a runnable,
physically validated benchmark. Specify and test the evaluator for new task
predicates; the old box-in-bin evaluator cannot score arbitrary new missions.

Freeze the scene manifest / placements / starts, goal semantics, seeds, budgets,
difficulty rubric, cohort membership, permitted observation interface, evaluator
implementation and harness configuration. Freeze any clarification responder
policy before execution; replies may clarify user intent, never reveal a private
plan or oracle coordinates. Keep reference DAGs, hidden states and expected
trajectories separate from the public mission, and do not enforce them as a
unique solution. Necessary user constraints should sound natural, not turn the
mission into a test specification. Hidden arbitrary constraints must be removed,
not merely moved out of the visible text.

Only after explicit evaluation is in scope, dispatch through the native DSH user
message entry point. Do not provide the reference plan, call HR tools on behalf
of the tested model, patch code mid-trial, teleport the robot or modify physics to
help it succeed. Safety cancellation is recorded, not hidden. Development fixes
start a new version; preserve prior attempts and compare like-for-like cohorts.

Deliver the task pack, source scene evidence, difficulty / feasibility report,
missing-skill list, freeze or admission status, and exact next commands. Report
design coverage, world-review coverage, current-policy coverage and measured
success separately. Never collapse them into one “success rate.”
