# ClawSpine: current DSH development rules

## User correction 2026-09-28: one navigation algorithm

Navigation algorithm development must maintain one shared algorithm artifact and candidate
lineage across all configured benchmarks. Benchmarks are evaluation dimensions,
not separate algorithm search trees. Observation/action transport adapters may
differ; do not create benchmark-specific algorithm variants. Each version exposes
its frozen per-benchmark smoke, DEV and selection coverage. Missing measurements
need an explicit owner action or recorded version disposition. Historical failures
must not masquerade as current obligations. The September 26 run remains archived
per-benchmark history, never reinterpreted as unified-algorithm evidence.

Read the parent workspace `AGENTS.md` as well. This repository is the TypeScript
DSH plugin workspace. Its canonical design is `docs/migration/ARCHITECTURE.md`;
start with `docs/README.md` for current guides versus dated experiment records.
The retired Python Agent core, channel adapters and standalone Web app are no
longer shipped. Git history, not a parallel runtime on `main`, preserves them.

## Outer developer and inner embodied harness

The GPT-6 coding assistant conversing with the user is the external developer,
task designer, test dispatcher and evaluator. **DSH + DeepSeek V4.1 or another
explicitly configured model, ClawSpine's native plugins, and the robot
execution policies are the system under test.** Never conflate these roles or
route the tested robot's decisions through the external coding assistant.

Author and probe scenes in isolated development instances. Freeze task, scene,
model, code, observation interface and evaluator versions before scored runs.
During a scored trial the outer developer may observe, submit the specified user
message and request a safety stop, but must not supply private solutions, operate
robot tools on the harness's behalf, edit the scene, or repair the running program.
Changes belong to a new version / development run; retain all previous outcomes.

Use `skills/design-scene-tasks/SKILL.md` for scene-grounded task generation. Keep
world feasibility, current policy support and observed success separate. Prompt
rewrites and spawn perturbations do not constitute new task families. Unknown
feasibility is allowed only in a declared, bounded exploratory cohort; known
impossible requests belong to separately scored refusal / clarification tests.

Generated missions default to human spoken goals. The inner harness must infer
task boundaries, relevant objects, destinations and action order from the goal
and permitted observations, with focused clarification when necessary. Do not
expose a checklist or hide the same checklist as the sole acceptable private
oracle. Reference plans are nonbinding; accept goal-consistent alternatives and
do not force motion of already-correct objects merely to increase task length.

Scenes supply environment and object data. Navigation/manipulation skill APIs
inside the tested harness are unified across scenes, not kitchen/Galileo-specific
tools or task-goal whitelists. Task success predicates belong to the outer
orchestrator. Simulator backends and Core expose factual execution/stop/resource
receipts, not benchmark success. A simulator-specific adapter may implement the
same interface; it must not silently replace G1 or drive environmental joints
directly to simulate a successful robot interaction.

## Local workflow

- For ClawSpine parallel navigation and software experiments, use the project
  skill `skills/parallel-evolution/SKILL.md` and its NAS handoff reference as the
  maintained workflow, not the global distributed-training skill. This is native
  agent/simulator experimentation, not DDP. Reuse developer/worker shared NAS for
  versioned foundations and artifacts; keep mutable workers and caches separate.
  Update the project skill from measured rounds instead of adding permanent
  model/task/controller restrictions. Its current runner limitations are explicit.
- New navigation experiments use the ordinary native DSH session described in
  `docs/migration/THIN_RSI_STAGE1.md`, not a mandatory HR Supervisor or named-agent
  delegation chain. Natural-language responsibilities remain skills; generated
  plugins, tools, subagents and Low Reflexes are ordinary modules. Human rules
  and stop are not optional skills the model may silently omit.
- Explicit module-development experiments may change tested modules within their
  declared budget. Record the initial foundation, generated source versions and
  actual load/use. This exception does not relax the frozen-code rules for scored
  benchmarks above. Outer infrastructure repairs end the current recorded version;
  identify continuations and preserve the failed record. Never present a post-trial
  repair as code proven in an earlier video, or a component test as task success.

- Preserve the experimental, pluggable design of DSH and ClawSpine. Core and
  transport enforce only coordination/protocol necessities (authority, valid
  data, cancellation, resource ownership and truthful release), not task-risk
  policy or fixed controller/model implementations. Semantic safety belongs to
  Safeguard and the evolving safety system. Robot-specific limits and smoothing
  are controller-owned configurable experiment parameters; avoid duplicating
  them across tool schemas, HR prompts and transports. Record model/controller
  provenance for the outer evaluator without making it a universal runtime gate.

- Preserve the existing dirty worktree and earlier evidence. No automatic commits,
  pushes, rewrites of accepted runs, or destructive cleanup.
- Use Node 24 and `corepack pnpm@11.7.0`; `pnpm check` is the local portable
  acceptance suite. Use targeted tests, followed by broader
  checks proportional to changed runtime behavior. Isaac / Arena code runs in the
  pinned container, not by importing Isaac packages into the host Python.
- Backend testing: `pnpm test:self-evolution` runs the small current-flow acceptance
  suite. Add the affected group(s), e.g. `pnpm test:self-evolution tree recovery`,
  or a module such as `test_scheduler`. Use `pnpm test:self-evolution:full` for
  broad integration changes; do not run discovery after every local edit.
  Retired compatibility tests have been removed. Add meaningful behavior or
  incident regressions to the relevant group, consolidate equivalent input cases,
  and expand daily acceptance only when a new critical contract warrants it.
- Scene downloads go to an external cache with source/version/license/status
  manifests. Do not check large assets or credentials into Git; do not accept
  research-only dataset terms on the user's behalf without their confirmation.
- Update the parent `progress.md` after each completed round and put architecture
  opinions in the parent `REVIEW.md`.
- Maintain `docs/benchmarks/README.md` whenever a benchmark entry point, supported
  interface or validation status changes. Link a separate dated report with the
  actual code/model/robot versions, fixed denominator, native and physical
  evidence, recording type and remaining limits. Keep asset availability,
  simulator smoke, native DSH execution and measured task success distinct;
  preserve earlier failed runs and their original verdicts.

## VLN 72-hour closeout (user instruction, 2026-09-21)

The isolated 72-hour run has ended. The user authorized source consolidation
back into the local main workspace and a full retrospective. Preserve unrelated
dirty work and historical results. No new experiment budget or push is implied.
Start at `docs/self-evolution/README.md`; historical control-plane sources live
in `experiments/navigation-72h-20260917/`, not as default autonomous services.
The maintained dashboard is `tools/self-evolution-dashboard/` and needs explicit
`RUN_ROOT`; its runtime data remains outside Git. Keep component acceptance,
actual worker execution and a complete scored comparison distinct.


## Navigation experiment orchestration v2 (2026-09-21)

Current site startup uses `scripts/evolution` and
`~/.config/clawspine/system.toml`; see `docs/self-evolution/system-entry-20260929.md`.
Domain research goals, dataset bindings and optimization priorities belong in
per-task TOMLs such as `tasks/vln.toml`, selected by `fresh.task_profile_file`.
Keep them out of generic platform role prompts. Outer Codex work records the
selected task profile; its embedded-platform targets are not proof of on-device
performance. See `docs/self-evolution/task-profiles-20260930.md`.
Use `start --fresh` for an explicitly requested clean campaign, `start` for the
current campaign, and `doctor` to verify actual service bindings. Do not add
experiment paths to separate systemd units or stack new override layers.
New campaigns capture the complete main repository and explicit input template;
never clone a prior task database, Codex session, smoke verdict or fee history.
Shared frozen inputs and persistent infrastructure remain explicitly declared.

New experiment orchestration uses `tools/self_evolution/`: one SQLite task queue, one
controller, reusable worker/native adapter and one facts projection. Read
`docs/self-evolution/README.md`. Legacy `experiments/.../legacy-control` is
historical source, never a required launch path. Do not recreate review-of-review,
free-text blocker dispatch, per-round source-text rewriting, or default paid
polling. Work-item failures have bounded attempts; model task failure remains a
valid measurement. Preserve first errors, actual model/source bindings, fixed
comparison scope, budget/stop and resource release. HGM search schedules DEV;
it neither scores nor approves candidates. Explicitly distinguish CPU contract
checks from real native GPU execution and navigation improvement.


Before baseline for a configured benchmark/model, run its tiny native smoke task
and verify native loading, actual model execution, evaluator binding and resource
release from execution receipts. The current `runtime-runnability-v1` contract
does not require correct retrieval, narration, movement, memory use or actor STOP;
ordinary algorithm mistakes are measured by the frozen benchmark evaluator.
Smoke is unscored. Outer image inspection can be a development diagnostic, not
an additional semantic admission gate. Complete B0 is a persistent obligation;
research and CPU implementation can run in parallel. Candidate DEV coverage follows
available execution capacity and measured overhead: prefer the complete fixed cohort
when it fits, and use partial DEV/selective expansion when resources or research
value justify it. Do not retain a fixed small seed despite ample capacity. Final
selection requires a frozen shortlist plus complete same-condition baseline.
See `docs/self-evolution/benchmark-smoke.md`.


## User correction 2026-09-23

Do not impose cost/token/GPU-hour/run-duration budget gates on new navigation experiment work. Preserve observational accounting, explicit user stop, concurrency capacity and frozen benchmark action/runtime limits. Fix infrastructure separately from model-behavior hypotheses. Dashboard must provide real controller conversation, actual explicit ModelTrace/AIG checks, and multi-stage evidence-based execution progress; original components and interactions must be retained. Chat/detection services do not automatically restart finished evaluation tasks.
