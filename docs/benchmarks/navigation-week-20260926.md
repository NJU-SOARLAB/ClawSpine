# Navigation week: fresh B0 and terminal evidence repair (2026-09-26)

This isolated run is `agent-native-navigation-week-20260926`. Actor and memory use
qwen3.8-flash. The fixed comparison denominator is 6 DEV + 4 selection units per
scope (R2R-CE and RxR-CE), 20 total. Historical scores are not inherited. GPU
resource class remains 2 with total worker/GPU capacity 10. The existing deadline
is 2026-10-02T17:16:53.954435+00:00; no new consumption budget is introduced.

## Measured evidence

- R2R smoke `t-25985bf8819e4c7e`, mdak job 57741, failed and remains unavailable.
  Its private native receipt verifies model binding, unchanged inputs, admission
  and release. All eight upstream requests returned HTTP 200. The ninth request
  was rejected locally by the frozen proxy request limit with `MODEL_CALL_LIMIT`;
  DSH surfaced `429 MODEL_CALL_LIMIT` as `RATE_LIMIT`. This was not an observed
  upstream rate-limit response. A left turn and image-memory retrieval occurred,
  but actor STOP did not. Cleanup release is not actor STOP or smoke acceptance.
- RxR smoke `t-e4c7c5ed8e044957`, mdak job 57742, passed outer Codex review. The
  actual observation pair visibly changes from the wooden door/rug view to the
  toilet/grab-bar view after TURN_LEFT. Native conversation/tool receipts include
  initial-image memory retrieval with observed hash, route-notes write/read,
  actor STOP and verified resource release. These are observation frames, not a
  simulation-truth recording. This smoke contributes no navigation score.
- RxR first three-unit DEV batch `t-74964629182848a1` completed on its frozen
  v1 configuration: 3 valid measurements, 0/3 success. Each native receipt ends
  at the frozen task time limit and verifies admission, model binding, unchanged
  inputs and release; mdak job 57743 succeeded and released. R2R DEV task
  `t-35d4e28e818d4342` retains its original dependency failure. No navigation
  improvement is established.

## Prospective v2 repair

Native terminal classification now recognizes the exact local
`429 MODEL_CALL_LIMIT` sentinel as model-incomplete/task-limit and preserves
actual provider errors. The adapter propagates native terminal codes/messages
instead of replacing them with a generic incomplete-receipt failure. A completed
transport with model-incomplete still does not establish smoke pass or task success.

The next smoke protocol retains observe, one small left turn, before/after
comparison, initial-image memory retrieval and actor STOP; it removes the
additional route-notes write/read. Frozen limits remain eight requests, two
actions and 180 seconds. This is a new smoke version, not a retrospective pass.
The original evidence and failed verdict are unchanged.

Worker foundation v2 was published to the run-specific NAS path and its five
files read back with matching hashes. The source archive SHA256 is
`c544fa36b05405d1b43604fb334534fda785c0e3b082f58cc3a49007f12249a0`;
v1 remains `b33eeeb8faa23326fe637632dafa670e957a0b98a09da4454f136815dd9d8e3e`.
Controller deployment `t-c0ecaa06b7ac40d7` completed. The loaded deployment receipt
and controller `loaded_source` agree on immutable release
`4f9f7973094601a1c3c3-86cb39de`, with source SHA256
`4f9f7973094601a1c3c3adc5bdb5fcb35cfbbae64218c5ad96645ec366889740`.
Publication checks and runtime imports passed. Both subsequent GPU workers
confirmed the v2 archive digest above, with verified foundation consumer readback.
Actual new-version smoke execution and outer review now establish bounded
connection recovery; the request-limit failure branch itself was component-tested,
not exercised by these successful smokes.

Fresh v2 smokes are registered as `t-80a4565e276f45df` (R2R) and
`t-6ba025da74f44c0d` (RxR), using the v2 NAS bootstrap and unchanged smoke limits.
The first three R2R DEV units (`t-1b8b6a5ed331417f`) and remaining three RxR DEV
units (`t-34b93dd01e6243a2`) depend on their respective new smoke acceptance.
The first RxR DEV batch is not repeated. All tasks use the current queue/mdak.

Both v2 smokes completed and passed all seven outer Codex checks: observation,
model, tools, action, memory, evaluator and stop/release. R2R used seven model
requests (mdak 57752); RxR used eight (mdak 57751). Both actually executed
TURN_LEFT then STOP, retrieved initial image memory with delivery evidence,
preserved model/input bindings and released scheduler resources. Actual RGB pairs
were inspected: R2R bed/door features move right and the flag leaves the view;
RxR reveals the toilet/grab bar after the left turn. These are observation frames,
not continuous simulator recordings. Both independent evaluators produced valid
measurements with navigation success false; smoke is excluded from scoring.

The first R2R and remaining RxR DEV batches are running after smoke acceptance.
Remaining R2R DEV task `t-2797969534dc4d73` is registered with a dependency on
its first batch. No selection results or navigation improvement are claimed.
CPU replay task `t-2522bfb1b50345e3` is registered to build explicitly labelled
observation-frame replays for the existing Dashboard.

Both review processes retained a nonfatal model-list refresh diagnostic (response
missing the expected `models` field). Reviews nevertheless completed with bound
Codex session IDs and seven passing checks. This diagnostic is preserved separately
from the successful GPU bodies, whose first-error fields are null.

## Validation and evidence locations

Node 24 targeted native tests: 14 passed. Adapter Python tests: 13 passed.
Self-evolution Python suite: 252 passed. Dashboard package suite: 386 passed.
An initial Dashboard invocation from repository root failed three path-dependent
tests; its prescribed package-directory invocation passed. Full `pnpm check`
passed architecture, documentation, secrets and type checks, but encountered an
unhandled `Safety supervisor is disposed` rejection in dsh-adapter. The affected
five-test heartbeat file passed in isolation and the full dsh-adapter package
subsequently passed all 23 tests; the initial error has not reproduced. The full
check is not recorded as passing. Shared workspace dependency resolution points at the main development
checkout, which has not been modified by this repair.

Operational receipts and logs are outside Git under
`agent-native-20260926/implementation/navigation-repair-v2/` (foundation build and
publication, versioned config/templates, regression logs and native inspect).
Original attempt evidence is under `navigation/attempts/<task>-1/`; private
receipts and benchmark answers remain outside candidate artifacts. Loaded-version
and registered-task snapshots are in `inspect-loaded.json` and
`inspect-v2-registered.json`. Completed recovery evidence with execution hashes,
worker source identity, native calls, review provenance and release receipts is
in `v2-recovery-evidence.json`; queue state is in `inspect-v2-smoke-pass.json`.
