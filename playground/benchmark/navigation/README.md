# Native DSH navigation evolution benchmark

> 2026-09-21：本目录已归主仓库，保留初始driver及软件测试；历史日期/模式限制仍在。
> A60实际修复与g007完整源码以独立版本保存在 [归档](../../../experiments/navigation-72h-20260917/README.md)，不将不同版本混合后冒称已验收。
> CPU组件测试不证明真实worker或导航成功。后续统一executor设计见 [复盘](../../../docs/retrospectives/navigation-72h-20260921/README.md)。


Implementation workspace for the 72-hour experiment specified in
[`docs/dev_plan/navigation_2026_9_18.md`](../../../docs/dev_plan/navigation_2026_9_18.md).
This directory is in an independent captured checkout. The original development
workspace is untouched. Implementation and admission status are recorded in the
experiment-root `progress.md`; a file or component test is not a navigation score.

Codex + GPT-6 proposes falsifiable hypotheses and decides keep/revert. Native DSH
+ ClawSpine executes tasks with one immutable `qwen3.8-flash` or
`deepseek-v4.1-flash` per instance. Both models use the same candidate prompts and
modules. All memory language generation inherits that model. The fixed external
768-dimensional embedding service is a separate non-generative dependency.

`suite-plan.json` is the preregistered target size, not an episode manifest.
Actual episode IDs, scene identities, official source annotations, sensor/action
budgets and evaluator versions must be frozen before B0. Holdout scenes are
disjoint across all related suites. Official tasks retain their original language.
Public actor inputs and privileged evaluator inputs are separate files and mounts.

`prompts/B0.md` is the initial common navigation prompt; its original-goal
development pilots are unscored and do not establish formal B0.
[`prompts/P1-progress.md`](prompts/P1-progress.md) is a shared experimental candidate
that makes repeated-view recognition and scan recovery explicit. It changes one
paragraph and is evaluated against fresh B0 instances on the same development
episode with both exact models. Neither prompt has an H/E recommendation; that
requires measured dual-model selection and independent holdout.
The evaluator reports all planned units, including not-run and infrastructure
failures. Missing success or usage is null; transport termination is not success.

Runtime layout:

- `memory-plugin.mjs`: native DSH adapter to the Evidence Atlas r54 prefix sidecar.
- Per-instance sidecar, state, source, session, settings, ports and writable caches
  are private. GOAT retains memory within one sequence, then starts fresh.
- Simulator/controller APIs report measured action, collision, stop and release.
  Private success predicates remain in the external evaluator.
- Events are appended to the experiment `results/events/` ledger; the read-only
  dashboard and Feishu reporter consume the same `report_snapshot`.

All H100/RTX simulator and evaluation computation uses bounded md-ak2.3.0 jobs
submitted from the Wuying cloud host. Developer hosts manage data and artifacts
only. The shared NAS distributes frozen files; it does not carry model/control
loops. Keep actual GPU/model/runtime/image/source identities in each receipt.

At T0 the dashboard is infrastructure, not a statement that benchmarks are ready.
Data restoration, renderer admission, native image-action-image closure, actual
memory detections and G1/Sonic stop/release remain explicit gates.

The [Habitat implementation](habitat/README.md) now contains the annotation
compiler, native tools, private bridge, evaluator projection and freeze checks.
See its admission limits before scheduling a scored episode.

G1/Sonic local waypoints now select the versioned
[`controllers/sonic-practical-v1.json`](controllers/sonic-practical-v1.json) through
the model profile and generic `--navigation-config` launcher option. It uses
0.20 m / 0.35 rad stopped-pose tolerances, begins stopping at 0.10 m / 0.20 rad,
and uses a 0.20 m/s navigation minimum speed without predictive braking.
Measured stop, cancellation and Core release remain required; direct whole-body
velocity commands and official task success metrics do not change. See the
[accuracy evidence and validation scope](../../../docs/benchmarks/navigation-sonic-practical-20260918.md).
This new configuration awaits one short native navigation smoke; old failures
are not rescored with its thresholds.

The first [matched development comparison](../../../docs/benchmarks/navigation-prompt-authoring-20260918.md)
retained P1 without promotion: Qwen improved on one case, DeepSeek route efficiency
regressed, and the preregistered turn-tail criterion was not met.

[`prompts/P2-route-recovery.md`](prompts/P2-route-recovery.md) is a new shared
experimental recovery candidate: react to confirmed repeated lack of progress
while keeping the current instruction clause and landmark order. Its prospective
eight-trial development comparison covers original R2R/RxR fixtures with fresh
B0 controls. No P2 performance or promotion is established by this description.

The [eight-trial development result](../../../docs/benchmarks/navigation-route-recovery-20260918.md)
rejects P2: no goal successes and lower mean nDTW for both models. Earlier
prospective descriptions remain provenance, not current performance claims.

Prospective scored trials can use the named
[`navigation-local-frozen-v1` condition](../../../docs/benchmarks/navigation-local-frozen-20260918.md):
original tasks with frozen local assets and Habitat-Sim0.3.3, with official
equivalence explicitly unclaimed. R2R development can run through a scoped
execution-cohort receipt while the complete228-row ledger retains other cohorts
and G1 as pending; old authoring outcomes stay unscored.
