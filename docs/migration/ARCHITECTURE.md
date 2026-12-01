# ClawSpine architecture

The current product path is a **native DSH session plus thin robot plugins**.
DeepSeek Harness owns the Agent, model/provider calls, history, compaction,
subagents, cancellation and tool trajectory. ClawSpine does not run another
chat loop or require a Mission/HR delegation chain.

![Runtime ownership](../assets/architecture.svg)

## Three owners, one observable execution path

The proposed outer evolution controller is a persistent Codex CLI session with a
thin deterministic execution substrate; it evolves both DSH artifacts and its
orchestration code. See the [2026-09-25 architecture proposal](../self-evolution/codex-controller-architecture-20260925.md).
This is a design direction, not a claim that the live Python-driven experiment
has already migrated. The native DSH ownership boundary below remains in force.
The [long-term memory proposal](../dev_plan/self_evolution_2026_09_25.md)
targets ten GPUs over one week first: one self-hosted Hindsight service for the
outer developer's experience, with execution facts and native spatial memory kept
separate. Larger distributed deployments are future extensions, not prerequisites.

| Owner | Responsibility | Does not own |
| --- | --- | --- |
| Outer developer / experiment runner | Scene preparation, task dispatch, frozen run configuration, versioned evolution and independent scoring | The robot's perception, planning or tool decisions inside a scored trial |
| DSH + ClawSpine plugins | Native sessions, tool/code execution, robot observations, module loading, resource coordination and human controls | Hidden evaluator goals or an implicit scene-specific solution |
| Robot platform / simulator | Sensor production, calibrated camera geometry, controller execution and measured stop/readback | LLM reasoning or a task-success claim |

The normal path is `native user message → DSH model/tool loop → robot tool or
generated module → Low Reflex/controller → physical observation`. Direct tool
calls, Code Mode and dynamically loaded plugins share the same robot service
boundary and native trajectory. The outer coding assistant prepares this
environment; it is never silently substituted for the model under evaluation.

## Native composition

`scripts/launch_dsh_rsi.mjs` composes `@clawspine/dsh-runtime/native`, the native
platform supplied by the in-repository `playground/` tree, and `@clawspine/dsh-ui` into an
ordinary DSH session. The launcher provides an agent workspace, simulation
identity, documented tools, human rules and module examples. It submits no task
unless an outer runner explicitly does so.

- Native modules can be tools, plugins, subagents or Python Low Reflexes.
  Registration is real: Low Reflex code executes in the body loop and its
  version is recorded. A JavaScript tool definition is not itself a controller.
- HR is a useful natural-language responsibility, not a mandatory process type.
  Existing TypeScript HR packages are optional compositions with native sessions.
  New code should not introduce a second supervisor merely to reach the robot.
- DSH preview imports and declaration merges stay inside
  `packages/dsh-runtime/src/compat`. The pinned ABI is **0.2.2-rc.5** /
  **Cordis 4.1.0**. All other packages use that facade.
- `@clawspine/core` remains framework-, provider- and platform-neutral. It
  coordinates factual state, resource ownership, idempotency, cancellation and
  truthful execution receipts; it does not prescribe task plans or model IDs.

The [package map](../reference/packages.md) distinguishes native runtime,
optional compositions and transport libraries. The retired Python Agent core,
channel adapters and standalone dashboard are not shipped. The
[archived migration design](../archive/dsh-migration-architecture.md) describes
their historical relationship, not current startup requirements.

## Human rules and recovery

Human stop and human-authored rules remain independent of generated skills.
Settings explicitly distinguish simulation from reality, permitted observations,
privileged scene access, restart permission, rendering and storage.

Execution holds its resource lease until the controller actually drains.
Cancellation requests a stop; it cannot fabricate proof of physical release.
An independent emergency channel must not wait for an ordinary lease. Model
failure, a dropped object, human stop and a terminated simulator are different
facts and must not be collapsed into one irreversible state.

Simulation reset is an explicit world-state change owned by the launcher. It
restarts only the body instance belonging to that run and retains DSH history,
generated files and restart receipts. Generated in-memory Low Reflexes need
registration again after a reset. A human stop is not silently cleared by model
code. Recovery and reset interfaces must expose partial failure honestly.

Semantic safety belongs to human rules, Safeguard and later learned checks—not
a growing list of task-specific hardcoded gates. The future Safety Intent Kernel
reviews executable **intent**, not every actuator sample; it remains a
[research TODO](SAFETY_KERNEL_TODO.md), not an implemented safety guarantee.
Existing optional HR/ROS compositions may enforce their own declared safety
contracts; those contracts are not imposed as a second native-session lifecycle.

## Native UI, observations and credentials

Robot discovery uses actual platform telemetry. An empty optional HR directory
does not mean the robot is offline. The plain authenticated root opens the
default native session and Dashboard once; subsequent user session/layout
choices are preserved. DSH owns Chat, Trajectory, model selection and settings.
The robot UI contributes native sidebar/docking/settings surfaces rather than
another transcript, model picker or login system.

The Dashboard carries bounded live telemetry and opaque media URLs, not a
high-frequency sensor archive inside session history. Tool-used images remain
part of their native tool results; dense raw archives are opt-in and sparse
images default on. Privileged scene facts default off. Disabling odometry also
removes world-camera poses from the corresponding public observation surface.
Camera projection uses the completed render product's intrinsics and pose,
not stale USD/Fabric camera state or guessed field of view.

Web listening and Host/Origin trust use DSH's actual public configuration. Native
first-link authentication protects UI and plugin media routes. Body and lifecycle
services remain loopback-only. Network reachability from another device is a
separate deployment check, not something port binding alone proves.

New isolated profiles inherit allowed provider settings from the invoking
`DSH_HOME`, or `~/.dsh`; managed keys use the shared native credential store.
Do not copy sessions, Web authentication or raw secrets into run manifests.
The pinned subscription provider's small catalog patch retains its last successful
discovery on transient refresh errors; logout/invalid-auth handling still wins.
There is no hardcoded model inventory. See [provider configuration](../demos/native-provider-inheritance.md)
and [catalog regression](../demos/native-gpt6-catalog.md).

## Experiment and evolution boundaries

Scenes provide geometry and objects, not per-scene robot programs. Navigation
and manipulation use common interfaces; task predicates belong to the outer
evaluator. Natural spoken goals are public, while reference plans and oracle
object locations are private. A model may ask a material clarification and choose
any goal-consistent solution.

For a frozen benchmark, freeze scene, task, model, code, observations and judge
before submission through native DSH. No outer developer intervention inside the
trial counts as autonomous success. For an explicitly declared evolution run,
record the initial foundation, candidate source versions and their actual use;
keep each candidate's feedback separate from the next. A development repair
starts a new version and does not retroactively validate an earlier recording.

Parallel experiments use independent native instances: an outer `parallel_map`
worker receives a frozen trial, starts its private code/session/body/cache and
returns native trajectory, generated-source versions and physical evidence.
The first single-node/two-GPU run is documented in the
[concurrent trial report](../benchmarks/parallel-rsi-20260915-report.md).
It does not require a new inner HR hierarchy. Cross-node scaling and adversarial
same-UID isolation have not been validated.

Trusted per-instance module evolution is implemented; full recursive
self-improvement, adversarial sandboxing, automatic policy distillation and
sim-to-real qualification are not implied by it. Consult the
[documentation index](../README.md) for dated evidence and concurrent execution
guides. Reports must distinguish world feasibility, infrastructure availability,
algorithm coverage and measured task success.

## Compatibility and verification

`check:architecture` enforces dependency direction; `check:dsh` enforces one pinned
DSH ABI cohort. Exact-version upstream patches live in `patches/`, are applied by
pnpm and propagated into isolated profiles. Remove a patch only after its public
replacement passes the same regression tests.

The current checks and contribution workflow are in [CONTRIBUTING.md](../../CONTRIBUTING.md).
Portable tests, a real GPU smoke, a model-in-loop run and a scored benchmark
are separate evidence levels. Never present one as another.


## Outer navigation evolution: shared algorithm (2026-09-28)

One algorithm artifact and lineage is evaluated across all configured navigation benchmarks. Candidate identity is independent of benchmark identity; frozen observations/actions adapters, cohorts, model and evaluator belong to benchmark bindings. The outer Controller tracks complete cross-benchmark coverage and resolves missing measurements explicitly. Historical per-benchmark candidate trees remain archived, not merged into synthetic unified results. See [shared algorithm execution](../self-evolution/unified-algorithm-20260928.md).
