# ClawSpine + native DSH navigation self-evolution — final-window report

**Outcome: inconclusive.** The final artifact was frozen on time, but the experiment did not establish a complete benchmark comparison or a general navigation improvement. This report is complete as of **2026-09-20T16:31:53.028Z**; the immutable run deadline remains **20 September 2026,18:30:02UTC** (21 September02:30:02China time).

The reusable pipeline made concrete engineering progress: source-bound decision/preparation/retention checks were exercised, and a failed/no-benefit candidate was prevented from becoming a routine parent. One matched navigation pair nevertheless had success 0 / SPL 0 in both arms. A separate single DeepSeek guided-recall pair improved4/4 versus 2/4, with fewer calls/tokens, but that result does not establish general navigation, cross-model transfer or long-session gains. These distinctions are preserved in [research knowledge](../control/research-knowledge.json), rather than interpreting the historical `improved` workflow label as full selection.

## Frozen artifact and benchmark

The [immutable freeze](../control/final-artifact/freeze.json) was recorded at14:23:43UTC, before its14:30 deadline. Its SHA256 is `c97336f699be948f25ea75ed791d1c70b61f0a9c5f82a05a2c0b626c8ac3812c`. Eighteen files were verified at freeze; this review checked the receipt and authoritative references without rehashing large packages. Control and experimental candidate remain separate under existing retention. **No default or cross-model promotion occurred.** The [dedicated artifact report](final-artifact.json) remains the explicit authoritative projection even if an older general projection omits its optional field.

| g007 comparison inventory | Rows |
|---|---:|
| Valid |1|
| Invalid |8|
| Unrun |111|
| Unavailable |32|
| Total planned:76 selection plus76 control |152|

Of 32 scheduled R2R rows,9 finished and23 did not; another 88were deferred. The only valid result was a Qwen control timeout with success 0 / SPL 0. Invalid observations were not reclassified as valid. All seven integrated checkpoints are incomplete. Original228 B0 / 48 G1 denominators and frozen failures remain unchanged. See the [g007 decision](../control/benchmark-checkpoints/benchmark-g007-43abfbf5fd2e/decision.json) and [collection](../control/benchmark-checkpoints/benchmark-g007-43abfbf5fd2e/collection-0b7e907358220a28.json).

## Engineering recovery and remaining evidence gaps

Prepared-runtime setup and body/memory service startup were verified in their own jobs. Native g007 produced 572 HTTP-200 requests, with usage present for each; successful provider transport does not establish task success. Job 54347 verified the unchanged 10-second CLI before actor activity in 3.875 seconds and recorded actual cleanup. It did not reproduce the post-actor state.

The eight invalid trials have no recoverable verifier exception, exit status or timing because the frozen handler discarded them. The completed nine-trial audit and CPU-tested prospective logger are retained in [final acceptance](final-acceptance-checklist.json). No repeated UNKNOWN diagnosis, gate relaxation or paid retry was performed. A pre-actor pass cannot repair historical post-actor invalidity.

All 386 registered jobs are terminal, with zero active registered jobs. For the nine g007 trial receipts, socket cleanup is complete in 9/9; body release is confirmed in 8/9 and one receipt reports false. Historical private scratch/instance cleanup remains unknown. Scheduler terminal status cannot substitute for that missing proof.

## Usage, costs and resources

The public ledger snapshot covers **34,460/34,669 accounting units (99.397%)**, leaving 209 with missing usage. It records3,053,882,371known total tokens across rounds/models, not just g007. Cached inputs and reasoning outputs are subsets, not additional tokens. See the [bound usage snapshot](../control/final-artifact/report-20260920T163100Z/usage-snapshot.json).

The displayed **¥1,310.06** is a **partial reference estimate**, not an invoice or complete cash bill. Account observation date is2026-09-18T18:58:23.706Z. Actual cash and actual GPU-hours remain unknown. The conservative ledger retains100.634875 job GPUh charges,7.716667 research GPUh holds and192.000000 benchmark GPUh holds, including overlaps. Arithmetic availability is275.648459 of 576 GPUh; this is not a measured saving or launch authorization. The watchdog's separate 62.561457 GPUh allocation-duration metric excludes these extra holds and must not replace them.

## Final evaluation and disposition

The protected 16:30–18:30 UTC final window has begun. The conditional full 32-row start deadline 15:22:59 has passed; the block was never admitted because post-actor cause evidence was absent. Full original holdout is estimated at 17.68 hours and cannot fit. Holdout content was not read, no favorable subset was invented, and sealed evaluation remains **unmeasured**.

Retain the verified engineering modules, source-bound research decisions, scoped guided-recall evidence and all negative/unmeasured findings. The unvalidated content-search branch remains dormant; the execution-profile candidate remains experimental. Further scientific work is not authorized by this report. The original global 8 GPU / 576 GPUh budget, failure history, provider/inner model configuration and immutable deadline are preserved.

The scheduled handoff was actually consumed at 16:31:00 UTC and verified on the original SID with Astra high/Krill. Its [execution witness](../control/final-artifact/final-window-20260920T150445Z/trigger-state.json) distinguishes real execution from timer registration. The earlier acceptance-result hash discrepancy is retained as an [independent correction](../control/final-artifact/final-window-20260920T150445Z/result-binding-correction.json); dynamic report snapshots are freshly bound rather than rewriting old references.

The scientific report is complete with the limitations above. The deterministic supervisor/watchdog remains responsible for deadline enforcement. No identical LLM followup is requested. Machine-readable facts, retained findings and missing-work dispositions are in [final-report.json](final-report.json).

A single deterministic public closeout snapshot is registered for **18:29:10UTC**, with a 40-second cap before the deadline. It is **scheduled, not executed** and will write `reports/final-closeout-snapshot.json`; it cannot launch a model, experiment or review. The report above remains an as-of factual conclusion. See [scheduler readback](../control/final-artifact/report-20260920T163100Z/closing-snapshot-registration.json).
