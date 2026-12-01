> 2026-09-21 归档说明：本页记录本轮结束时的设计/规则/状态，不自动授权继续运行；当前准则与后续简化设计见 [入口](README.md)。原运行专属链接在归仓后可能仅能通过源码归档定位。

# Integrated benchmark closure

The original plan section10.2 requires one common frozen candidate per generation,
both models on complete selection and an explicit scientific decision. The current
outer implementation is [benchmark_cycle.py](../../../../control/benchmark_cycle.py)
with a [navigation adapter](../../../../control/navigation_benchmark.py).
Read the executable [contract and current limits](../../../../control/benchmark-checkpoint-contract.md).

DEV implementation/actual-use is useful evidence but closes only the microcycle.
A durable benchmark queue owns integration/freeze/evaluate/collect/decide separately.
Cadence, coverage and resource/time reservation are experiment configuration;
no generic robot gate or scene-specific heuristic was added. The original
supervisor dispatches the queue after the current turn and explicit user work,
before another research cycle. Missing evidence blocks without repeated LLM calls.

Original228/closed50/G1-48 and prior results remain immutable. Full selection is
76 candidate tasks across both models; fresh paired controls add76. Unavailable
G1 and incomplete native rows stay in the denominator. The current6h/4GPU window
cannot fit the39.444GPUh frozen worst-case full comparison, so the owner must
reserve feasible work and disclose incomplete generation coverage. Holdout stays
sealed; the original full17.68h estimate no longer fits the remaining run.

Public checkpoint/progress/decisions feed an optional safe snapshot projection;
actual measured results use the existing native trial event → suite metrics →
trend chain. Planned/running/incomplete states never become score points. CPU
regression evidence and actual runtime activation are separate from unrun native
benchmark results. This implementation has not yet measured a new candidate.


## 2026-09-20 independent acceptance amendment

The prospective budget revision removes the artificial4GPU restriction while
retaining original8GPU/576GPUh/deadline and final2h. All120 executable paired
Habitat trials cost28.333GPUh including lifecycle,36.833GPUh with30% margin.
Current ledger capacity and actual source/worker readiness are separate facts.
Original76/152 rows, unavailable16G1 rows, immutable plans and current claims
remain. See the revised run-host `control/benchmark-checkpoint-contract.md`.

`benchmark_trends.py` publishes source-bound complete suite/model points;
`dashboard/src/integrated-benchmark.mjs` loads them via the real collector and
evolution history builder. Full valid suites can score while whole generation
remains incomplete. Candidate source changes are expected variation; exact
task/evaluator/observation/condition/trial budget identities determine scope.
Timeout-success contradictions and model-incomplete successes cannot score;
partial metrics/timestamps remain evidence. No deployment equality or promotion
is fabricated, and holdout stays sealed. Owner turn execution now honors the
benchmark wall cap. Runtime receipts distinguish prepared source from loaded
resident code; primary SID and ownership remain unchanged.
