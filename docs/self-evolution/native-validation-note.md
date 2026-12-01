# Agent-native synthetic CPU validation — 2026-09-26

Scope: isolated run `agent-native-implementation-validation-20260926` at
`/home/user/develop/ClawSpineEvolution/agent-native-20260926/validation`.
This is synthetic CPU orchestration evidence, not DSH robot execution or
navigation improvement. Old campaigns remain outside this work.

The responsible Codex session is `01a0d977-6146-75d0-a072-a152b4e5bf7e`.
The ordinary task-table worker ran `../fixtures/smoke_worker.py` against
`../fixtures/readings.json`, with zero GPUs.

- Original task `t-361879d9bbdb4f73`, attempt 1: exit 1, `TypeError` from
  summing floats and the numeric string `"2.5"`. The original worker snapshot,
  input hashes and execution receipt are preserved.
- Fixture repair: explicitly parse distances with `float`. Input is unchanged.
  Repaired worker SHA-256:
  `c60b49ae46a9d6b47a78a1ab1034fadaa5d8afc6796f0a71426119a7d98dfa33`.
- Recovery task `t-e188a70a41434294`, attempt 1: exit 0, mean
  `2.3333333333333335`, sample count `3`, process group released.
  Outer verification checked the execution receipt against `7/3` and `3`.
  Both receipts live under `attempts/<task>-1/execution.json` in this run.
- Hindsight recall succeeded. Sourced engineering experience was submitted as
  `agent-native-implementation-validation-20260926/cpu-repair-v2`, explicitly
  tagged synthetic CPU and not navigation. Retain operation
  `2318e6d3-c54d-51b4-84d9-b66a0fca9699` subsequently reported completed,
  with its child completed and zero extraction errors; the status receipt is
  preserved in `../fixtures/memory-status-response.json`.

The first publication task, `t-12b5797b2972494c`, failed with
`NATIVE_DEPLOYMENT_FAILED: Source changed since publication request`.
Its original execution receipt is preserved. Concurrent dashboard edits were
observed after the request; those engineering files remain untouched by this
controller. The replacement publication uses a separate snapshot under fixtures,
with matching source hashes before copying, after copying, and in the snapshot.
Installed runtime dependencies remain explicit shared references.

Replacement deployment `t-da613d6da1f74f6c` loaded source SHA-256
`7df0d657fb3c2ac7a93e7fc8a98337afd5caee7089fb252c92503bd8334f987c`.
Release-local imports passed. The same native session then dispatched
`t-c5b4370411e94a62`: exit 0, mean `7/3`, count `3`, process group released.
The completed CPU acceptance is recorded in `../fixtures/native-validation-final.json`;
the original loaded receipt is preserved as
`../fixtures/native-loaded-deployment-v2-preserved.json`.

## Final engineering integration publication

The operator subsequently froze the integrated engineering source. Review against
the prior snapshot covered memory accounting/status projection, Dashboard incident
delivery to the existing owner, prevention of duplicate owners when prior release
is unconfirmed, and suppression of unrelated successful-task wakeups during a
specific-task wait. Publication retains explicit installed DSH dependency references.
Existing engineering reports show Python 242/242 and Dashboard 386/386 passing;
this controller additionally ran 20 targeted owner, deployment and memory-accounting
tests, all passing (`../fixtures/final-integration-targeted-tests-v3.log`).

Both formal Hindsight banks now resolve `retain_extraction_mode=verbatim` and
`enable_auto_consolidation=false`, verified by GET after PATCH; configuration
receipts are in `../fixtures/memory-formal-bank-config-v3.json`. Historical records
were preserved. The independent fidelity report supports only 2/2 exact original
bodies, not general entity-graph or reflect correctness. A sourced synthetic-only
engineering memory was submitted as `integration-v3-review`; its asynchronous
completion is a separate verification from acceptance of the request.

This note remains the only source file authored by this validation controller.
The final integration publication will use a separate frozen fixture snapshot,
release-local Python and installed dependency import checks, and an explicit
loaded-version receipt. Its loading is pending at this note's publication request;
later fixtures and runtime receipts establish the outcome. This work authorizes
no navigation experiment and makes no navigation-improvement claim.
