> 2026-09-21 归档说明：本页记录本轮结束时的设计/规则/状态，不自动授权继续运行；当前准则与后续简化设计见 [入口](README.md)。原运行专属链接在归仓后可能仅能通过源码归档定位。

# Systematic self-evolution review

Prospective policy, 2026-09-20. The user asked the pipeline to diagnose its own
research process, select one useful improvement and execute it. Navigation is
the current testbed; this mechanism addresses search, feedback, retained state,
capability reuse, selection and experiment value across domains.

## Execution

```mermaid
flowchart LR
  E[New cross-round evidence or explicit request] --> P[Durable pending review]
  P --> R[Astra xhigh: competing explanations and one decision]
  R --> I[Durable pending implementation]
  I --> W[Astra high: implement and validate actual use]
  W --> C[Evidence-bound outcome and unresolved findings]
  C --> E
```

The existing supervisor and primary stage SID own both phases, serially. No ultra,
additional recurring agent or provider/model substitution is introduced. Actor
models, frozen trials and the original experiment deadline remain unchanged.
The original development checkout is read-only.

`control/research_cycle.py` maintains the queue and findings; configuration selects
the experiment's decision receipts. There is no scene-specific goal knowledge in
this module. The initial adapter reads public outcome receipts from Habitat;
another testbed can supply its own decision paths without changing the scheduling
contract. This is configured portability, not a measured cross-domain result.

Priority is: deterministic stop/deadline handling, explicit manual user work,
pending research review/implementation, ordinary automatic operations, scheduled
checkpoint. A science handoff is persisted before a different event can replace
`active-review`. Resolved/closed incident diagnosis events are retained and marked
obsolete instead of waking a paid model. This does not waive new incidents or
turn historical failures into successes.

Initial triggers are three fresh qualified cohorts without an established gain,
or a two-hour interval with new qualified evidence, or an explicit user request.
These are configurable research heuristics, not statistical claims or robot
runtime rules. Successful job activity does not clear research stagnation. No
new evidence means no repeated automatic research call.

## Review and implementation contract

The xhigh review reads a bounded cross-round packet and selectively opens the
few decisive source artifacts. It considers search breadth, feedback usability,
retained capabilities, selection and information gained per cost. It compares
at least three different mechanisms, can reject earlier interpretations, and
selects one concrete package with evidence, falsification, validation and stop
criteria. Existing foreground reports are not prescribed answers.

Both phases receive the complete [maintained research strategy](research-strategy.md)
inline in `research-packet.json`, with its path and content hash. The file is
limited to 3,500 characters and is reread for each packet; a missing, empty or
oversize strategy fails packet preflight before paid dispatch. Root/engineering
maintains it prospectively as evidence changes. Editing it does not trigger a
cycle. Coherent executable modules and algorithms, including integrated
candidates, are encouraged; neither wording/counter changes nor governance
changes are mandatory proposals. The spatial-memory comparison is a research
source whose preferred hypotheses may be rejected.

Use the existing decision fields for causal diagnosis: `systemic_diagnosis`
names the earliest consequential failure, its bounded source window and the
observation/state actually available (or unknown); `alternatives` includes a
competing causal explanation; `validation_plan` gives the cheapest discriminating
test and its contrasting predicted outcomes. Reuse traces, replay, diagnostic
tools or small DEV capability checks before a full comparison when informative.
Explain when those cannot discriminate; no GPU ritual is required. Debug GT
remains outer-only and cannot supply hidden answers or oracle routes to actors.
These are research obligations in the prompt, not a new mechanical causal judge.

High implementation receives the exact accepted decision and durable findings.
It must deliver an implemented artifact and actual-use validation with a measured
outcome. Component checks alone do not establish navigation improvement. A result
may honestly be improved, no-gain or inconclusive; candidate promotion remains a
separate scientific decision. Missing artifacts, incomplete work, interrupted
reviews or invalid contracts remain visible and do not silently retry.

Artifacts are `research-packet.json`, `accepted-research-decision.json` and
`implementation-receipt.json` in the normal review directories. The latter binds
files and hashes; file presence is not an independent verification of every
scientific statement. Original native/task evidence and reviewer interpretation
remain distinct. `reports/research-cycle.json` exposes the current state and
unresolved findings without changing the dashboard or billing ledger.

### Durable research knowledge

`control/research-knowledge.json` is a compact projection of the existing closed
cycles, accepted decisions, findings and implementation receipts. `project()`
migrates closed `state.current` and `state.history` entries before replacing the
current cycle or expiring its rolling history. `finish()` records newly closed
cycles. Writes use the existing research-cycle lock and atomic replacement.
Each cycle is indexed once; subsequent ticks read the index, not transcripts or
all historical receipts. Packet preview can derive missing entries read-only;
the next normal projection persists them. No new request or service is needed
for migration, and it does not reopen a cycle or alter its budget/history.

Entries retain mechanism, affected scope, outcome, measured change, source paths
and hashes, reusable artifact/validation paths, and finding dispositions plus
next implications. Rejected and resolved findings stay in the cycle snapshot
even if a later cycle reuses their IDs. Missing legacy sources are labeled
unavailable, never reconstructed from transcripts. Excerpts are explicitly
marked with an ellipsis; full receipts remain authoritative. The index stores
all migrated cycles; packets carry up to three recent cycle summaries and point
to the index for older or omitted material. Sources already lost before migration
cannot be recovered from this projection.

Use `implementation_scope` for component/model/task limits, `findings.next_validation`
for the next implication, and existing evidence/artifact/validation path fields
for reusable diagnostics. Keep reusable tools outside disposable candidate code.
On rejection, `finding_updates.explanation` records the negative result and next
implication. `summary` and `measured_change` separate pipeline engineering from
task utility: a historical `outcome: improved` is not itself a navigation claim.
Promising scoped experimental branches can be retained with counterevidence;
default promotion and cross-model transfer require their own evidence. A failed
bundle is not a routine parent. Existing artifact-specific retention and
preparation consumers remain authoritative; this index grants no acceptance.

## Cost and limits

The initial cycle permits two bounded CLI turns: xhigh review up to 1,200 seconds,
then high implementation up to 2,100 seconds. These are agent turns, **not two
provider API requests**. Review performs no new GPU/native/model probes. Selected
implementation may use at most 2 GPUh, two concurrent GPUs and eight trials,
inside existing global caps. Individual jobs still require their normal wall
caps and receipts. The decision validator rejects a larger declared allocation;
existing worker/job controls remain the compute enforcement layer.

The packet is capped at 18,000 characters and uses recent receipts plus an earlier
decision index. The existing SID retains conversation history; this cap therefore
does not bound the entire model input. Actual token use must be derived from the
session's cumulative checkpoint delta, not counted again as the whole historical
session. This version provides finite dispatch/wall budgets, not a hard monetary
or token ceiling. Unfinished work after the cycle budget requires an explicit
evidence-based continuation; it cannot fall through into ordinary blind retries.

The strategy and latest closed-cycle knowledge take precedence over bulk receipt
rows when space is tight. Older cycle summaries, older comparison receipts,
earlier receipt pointers and unresolved-finding excerpts can be omitted; their
durable source paths remain in the packet. Oversize essential context still
fails preflight rather than silently exceeding 18,000 serialized characters.
No new decision schema, planner, scheduler, paid polling or model-role change is
introduced by this extension.

## Explicit implementation recovery

A fresh `kind: implementation_recovery` request in the existing
`control/research-cycle-request.json` can continue `needs_attention` after a
failed/incomplete implementation. It reuses the selected decision and primary
stage SID through the normal supervisor, dispatching development/Astra high;
it does not repeat the scientific review. Root/the coordinator publishes the
request after inspecting evidence. No background repair agent or automatic paid
retry is introduced. Existing user authorization covers repaired-version
validation within the original envelope; internally chosen no-retry language
must not create a new user-approval gate.

The request includes `event_id`, `cycle_id`, `created_at`, `parent_review_id`,
`decision_sha256`, `original_deadline`, `scope`, and `failure` (`kind: bootstrap`,
`cause_id`, hash-bound `evidence`). `previous_artifact` and `repair_artifact` are
`{path, sha256}` bindings with different hashes; `software_checks` and
`accounting_evidence` are arrays of the same bindings, with
`software_check_result: passed`. These are coordinator-attested causal/check
claims: the admission code verifies identity, file hashes and numeric bounds;
it does not infer repair correctness from arbitrary file contents.

`prior_resources` explicitly records cumulative `gpu_hours`, `native_attempts`,
`outer_cli_turns`, `completed_trials`, `scored_trials`. Unknown actual GPU use
requires a conservative full allocation reservation. Failed bootstrap attempts
count toward the native envelope even with zero scored trials/model requests.
`remaining_budget` contains `gpu_hours` and `native_attempts`, exactly the original
cycle caps minus those reservations. `allowance` contains `gpu_hours`,
`native_attempts`, `implementation_seconds`, `max_concurrent_gpus`. Each recovery
is at most 1 GPUh, two new attempts, 2100 seconds and two GPUs, additionally bounded
by the original remaining envelope and selected decision's per-validation slice.
The decision's smaller original slice is not refreshed as a new cycle cap.

Admission saves `control/reviews/recovery-EVENT/request.json` and a parent snapshot
in `current.recoveries`; the original decision, failed launches, versions, results
and failure fields remain truthful. Claim increments cumulative `launches`
without resetting `max_launches`, and reserves the **entire** recovery allocation
in `resource_reservations`, even if the CLI crashes before reporting actual use.
Subsequent requests cannot refund or reduce these reservations. Actual cost
remains separately evidenced, not inferred as zero. Normal job controls remain
the execution enforcement layer, including global resource checks and deadline.

The dispatcher and claim recheck evidence and operator/deadline stops. Requests
with stale parents/dates, missing checks, changed bindings, unchanged/reused repair
versions, repeated recovery cause, semantic `no_gain`, or exhausted/expanded
bounds cannot dispatch. A consumed request cannot issue a second CLI turn.
An invalid recovery cannot create a new full review cycle. The explicit scope
prospectively overrides only the historical internal retry sentence; it cannot
change actor/provider/embedding/evaluator or promote a candidate. Same-cause
recurrence stops immediately, including within a recovery turn.

`finish()` persists valid implementation receipts and finding updates even for
`needs_more_work`/`blocked`. `implementation_attempts` retains each receipt and
recovery relationship, including intermediate negative evidence; closed-cycle
knowledge preserves those references. Incomplete state stays `needs_attention`;
unchanged evidence does not wake a paid model. Software/transport recovery and
native task utility remain separate claims.

For this run, the staged request and activation instructions are under
`control/maintenance/research-recovery-20260920/`. They reserve old job53838's full
780 GPU-seconds (0.216666666667 GPUh) and two native attempts from the original
2 GPUh/eight-attempt cycle; pre-recovery remaining is 1.783333333333 GPUh/six
attempts. The first recovery reserves 1 GPUh/two attempts, leaving at most
0.783333333333 GPUh/four attempts. The example is **UNPUBLISHED**; root owns live
request/state, HANDOFF and activation on the original primary session.

## Validation and activation

`control/tests/test_research_cycle.py` exercises durable scientific handoff,
operation-event priority, qualified evidence triggers, duplicate/crash behavior,
bounded context, stale incident disposal, actual artifact requirements and the
real supervisor subprocess seam with a fake CLI. The seam verifies xhigh, the
original SID, schema and hard turn wall cap without paid model calls.

The full control suite passed 173 tests before activation. The old review finished
naturally, and the supervisor was reloaded at an idle cgroup boundary. Runtime
hashes, primary SID and `model_reasoning_effort="xhigh"` were checked on the real
first research turn. Evidence lives under
`control/maintenance/research-cycle-20260920/`. That proves activation, not the
subsequent improvement outcome; the completed research/implementation receipts
provide that evidence when available.

The first real review selected decision-bound challenger preparation and a
different-task comparison, reducing its declared validation to four trials and
1 GPUh. The implementation handoff initially exceeded the packet bound before
any child launched. That failed attempt is retained. The complete accepted
decision is now referenced by hash instead of duplicating alternatives; packet
validation precedes the paid-work claim. The 174-test suite, including a large
decision regression, passed; idle activation then launched the selected high
implementation on the original SID. See `packet-repair.json` and
`activation-packet-repair.json` in the maintenance evidence directory.


## Completed outcomes continue the ongoing run — 2026-09-20

The prior idle guard exposed a deadlock: closed-cycle scheduling required an
external qualified cohort, but the next cohort could only be produced after
scheduling resumed. Copied proposal files also displaced richer implementation
outcomes in the evidence adapter.

The run now enables `continue_from_completed_outcomes`. A completed, hash-bound
actual-use receipt plus unresolved findings is new evidence for one subsequent
research cycle after the existing two-hour cooldown. Improved, no-gain and
inconclusive results all qualify as learning inputs; none implies promotion.
The previous cycle, failed attempts and reservations stay closed and unchanged.
Receipt fingerprints are consumed once; no fresh result means no paid polling.
A needs-attention implementation remains on the separate bounded recovery path.

Configured outcome globs include implementation/comparison outcome files and
prefer measured outcomes to copied proposals. Scoped utility is carried into
the packet without being relabeled navigation success. Status reports expose
the next research due time and missing or already-consumed outcome evidence.
The continuing run is still bounded by its original deadline, global resources
and per-cycle limits. Closing one selected experiment does not end that run.

Verification: 219 control tests passed, including replay of the real closed
spatial-memory recovery state, new-cycle selection without any externally
created experiment, exactly-once consumption and preservation of reservations.
The next xhigh review started through the normal scheduler at09:00CST; no manual
research request was injected to conceal the defect. Evidence:
`control/maintenance/research-continuation-20260920/`.


## Prospective outer benchmark obligation — 2026-09-20

`closed` and local `improved` close DEV implementation only. The [integrated benchmark queue](benchmark-closure.md) has a separate durable plan, frozen source identities, complete original selection inventory, factual collection and scientific decision. A due checkpoint blocks starting another automatic research cycle; active implementation and historical findings/receipts are preserved. Configuration controls cadence and remaining-time reserve, not a robot gate.
