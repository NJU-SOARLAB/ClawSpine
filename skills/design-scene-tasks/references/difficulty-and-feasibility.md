# Difficulty and feasibility rubric v1

Score the task's demands for the declared robot and observation interface, not
the weakness of the current checkpoint. Use integers 0–4 and retain the vector;
a mean hides whether a task is hard in navigation or contact manipulation. Every
dimension needs a rationale, evidence references and a `provisional` flag. The
anchors below are local benchmark conventions, not universal robotics standards.

Spoken goals are the default. Understanding/planning difficulty includes
resolving boundaries from context, identifying useful subgoals, choosing among
reasonable methods and recognizing when clarification matters. Do not increase
the score by adding long object definitions or procedural boilerplate. Genuine
uncertainty in user intent is separate from unknown physical feasibility.

| Dimension | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| Navigation | No base movement needed | Short, visible, open approach | Several metres or turns between work points | Obstacle detour, constrained approach or narrow passage | Several constrained work points / branches / replanning |
| Manipulation | No contact operation | Large rigid object, generous grasp/place tolerance | Constrained placement or reach / different grasp orientation | Bimanual coordination, tight containment or articulated-object operation | Regrasp / insertion / several coupled contact constraints |
| Perception | Explicit, currently observed unambiguous state | Visible distinct target | Distractors or viewpoint change | Occluded target or similar objects requiring active inspection | Multiple views / search stages and nontrivial relational identification |
| Understanding and planning | Direct single objective | Explicit short sequence | Dependent sequence or relational selection | Multiple dependencies, conditional branch or competing constraints | Long-horizon, state-dependent goals with deliberate sequencing / revision |
| Mobile-manipulation coupling | Base stationary during task | Approach and dock, then manipulate | Transport while holding an object | Loaded turning / limited clearance / docking at several supports | Multiple loaded legs, regrasp or manipulation-navigation interdependencies |

Record numeric measurements in addition to score labels: minimum passage width,
robot / carried-object swept envelope, shortest *traversable* path or unknown,
planned and actual distance, unloaded and loaded distance, docking tolerances,
object dimensions / mass where available, contact type and stage count. Do not
infer grasp force limits or carrying payload from appearance.

For Galileo start with measured local paths; do not promise a 5 m or 10 m route
until it fits the traversable scene. A collision-free path for a point does not
establish clearance for a G1 holding a box. A grid approximation is labelled with
resolution, inflation radius, floor support and conservative / optimistic biases;
do not call its length the exact continuous-space shortest path.

## Three questions, three different answers

1. **World feasibility:** Can the specified robot in principle achieve the state
   transitions in this actual physical scene, using the allowed action interface?
2. **Current harness support:** Are navigation / manipulation skills, perceptions
   and tool interfaces for these transitions implemented and validated in the
   current DSH + model configuration?
3. **Observed execution:** Did that frozen harness actually complete this trial,
   according to the independent evaluator and source evidence?

Never use an answer to one as proof of another. A known missing robot skill does
not make an otherwise reasonable task physically impossible; it is still a
capability gap that must be exposed before claiming the suite is runtime-ready.

### Evidence levels

- `unknown`: no adequate check; a name, prose assertion or rendered appearance is
  not physical evidence.
- `static-checked`: concrete scene properties / geometry / constraints checked;
  uncertainty remains about dynamics and policy execution.
- `physics-probed`: a bounded, identified simulation probe checked specified
  physical properties. Name the exact properties, not “the task is proven.”
- `pilot-demonstrated`: an identified development run completed the required
  transitions with recorded controller / policy and evaluator. This is not a
  held-out benchmark result and may not generalize to other starts or objects.

Evidence must bind a source artifact hash and a precise locator. A screenshot can
support visibility but not friction, door joints, grasp success or path clearance.
An edited source scene requires new evidence; old evidence cannot be carried over
without establishing which claims remain valid.

### Review checklist

- All named objects / supports / regions exist after scenario preparation.
- Initial poses do not interpenetrate, fall unsupported, obstruct every approach,
  or already satisfy the task through an authoring mistake.
- Ground support, robot height, reach and object footprint are plausible. Rotation
  and containment are checked in the correct frame; origin offsets are explicit.
- Doors / drawers actually have the necessary joints and usable travel. A handle
  mesh does not suffice. A dynamic drill body does not imply operational drilling.
- Paths include empty and loaded clearance; return routes remain usable after
  earlier placement / opening actions. New clutter can change reachability.
- A required causal/temporal graph has no cycles or unmet dependencies. It does not require an object
  simultaneously at incompatible places. Ordered evidence captures intermediate
  placement / return goals that a final-state-only predicate would miss.
- Success and failure are goal-grounded and measurable. “Tidy” or “reasonable
  place” may admit multiple acceptable arrangements; use observable affordances,
  shared conventions and necessary clarification. Do not secretly choose one
  location or demand exhaustive definitions from the user for routine choices.
- Time budgets follow route / skill expectations, with separate simulation and
  wall time; model inference waiting is not hidden or mislabelled real time.
- Natural instructions convey the user's goal; they do not enumerate private
  reference trajectories, evaluator answers or privileged hidden object positions.
  Review every enforced constraint's source. Author preferences and the chosen
  reference plan are not sources of user requirements.

## Composition and reporting

Default targets: at least 80% plausible world-reviewed candidates, at most 20%
exploratory unknowns, at least 60% meaningful long-horizon tasks. Set family caps
before running. Keep known-impossible negative controls in a separate cohort and
score the declared refusal / clarification behavior, not physical completion.

Count goal-required demands, not the length of a chosen example plan. A short
mission can lead to a complex sequence, and a long prompt can describe a simple
goal. Already-correct items and optional temporary moves do not create compulsory
milestones. For spoken tasks, unreviewed goal complexity is not credited through
the reference DAG. `inspect → grasp → place` is not
automatically a new long-horizon family relative to `grasp → place`. Avoid padding
with observe / wait / verify, atomizing one grasp into many redundant nodes, or
renaming the same operation graph. Conversely, two deliveries with an intervening
return and object selection have additional state demands even if they reuse the
same motor primitives. Report task-family and skill-family diversity separately.

Reviewer judgments and thresholds remain fallible. Publish exceptions and task
defects, retain original results, and do not redefine plausible to mean “our
current model usually succeeds.” A candidate pack below the review target is
useful development output, but not an admitted benchmark.
