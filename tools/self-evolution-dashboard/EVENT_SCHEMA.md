# Event and report_snapshot contract v1

Append complete newline-delimited JSON to `<run-root>/results/events/<producer>.jsonl`. Never rewrite admitted facts. A producer owns its source_id and strictly increasing source_seq; event_id is globally stable. Required envelope:

```json
{"event_id":"worker-1-0001","source_id":"worker-1","source_seq":1,"run_id":"navigation-20260917T183002Z","type":"trial_admitted","occurred_at":"2026-09-17T19:00:00Z","model":"qwen3.8-flash","candidate_id":"B0","generation":0,"suite":"R2R-CE","split":"dev","episode_id":"episode-0001","attempt_id":"attempt-0001","payload":{}}
```

suite names are `R2R-CE`, `RxR-CE`, `HM3D ObjectNav`, `HM3D-OVON`, `GOAT`, `MP3D-EQA`, `G1 Sonic`. split is `dev`, `selection`, `holdout`. No instructions, goal coordinates, hidden answers, keys, provider config, or complete conversation belong in public event payloads. A trial terminal must retain the exact envelope identity from admission.

| type | payload |
| --- | --- |
| `trial_admitted` | `{}` |
| `trial_finished` | `status: completed / infra_failed / cancelled / invalidated / timed_out`; `scored: boolean`; `success: boolean or null`; `metrics: {spl,ne,ndtw,goat_subgoal_sr,eqa_accuracy}` (observed values only) |
| `usage` | `request_id`, `role` (navigation/memory/embedding/outer_codex/…), `phase`, `input_tokens`, `output_tokens`, `total_tokens`, `cached_tokens`, `reasoning_tokens`, `cost_cny`, `billing_account` (TokenPlan/embedding/codex/…). Missing values omit or null. Each retry has its own actual request ID. |
| `worker_heartbeat` | `worker_id`, `instance_id`, `status`, `cluster`, `gpu_model`, `gpu_hours`, `candidate_id`, `eta`. Model in envelope. Do not include hidden task titles. |
| `candidate` | `parent_candidate_id`, `hypothesis`, `hypothesis_author: codex`, `decision`, `decision_author: codex`, `artifact_author`, `adopted_by`, `adoption_reason`, `prompt_chars`, `prompt_bytes`, `prompt_tokens`, `prompt_hash`, `evidence_ids` |
| `demo` | `media_id`, `title`, `outcome`, `duration_seconds`, `original_duration_seconds`, `playback_speed`, `edited`, `source_time_range`, `recording_kind` |

`status_notes.json`: array (or `{notes:[...]}`) of `{at,title,body,next_steps:[]}`; root author writes atomically. Entries with split=holdout are masked until reveal. `sync_status.json`: `{status,last_synced_at,last_snapshot_id,document_url,error}`. Caller is responsible for sanitizing these public notes. Keep source diagnostics and credentials outside these files.

Snapshot structure:

```text
schema_version=1, generator_version, snapshot_id, generated_at
source_manifest: plan_sha256, source_sha256, events_count, ledger_hash
run: run_id, t0, deadline, status, phase, models, limits, monitoring
progress: planned_b0, admitted, completed, valid, infra_failures, not_run,
          b0:{planned,admitted,completed}, holdout:{planned,admitted,completed,revealed}
usage: known_total_tokens, input_tokens, output_tokens, cached_tokens,
       reasoning_tokens, embedding_tokens, requests, requests_with_usage,
       coverage, cost_known_cny, cost_coverage, outer_codex_usage,
       coverage_scope, by_model[], by_role[], by_billing_account[]
models: [{model,admitted,completed,valid,success_rate:null,
          baseline_delta_pp:null,total_tokens,note}]
suite_metrics: [{model,candidate_id,suite,split,planned,admitted,completed,
                 valid,successes,success_rate,conservative_success_rate,
                 coverage,spl,ne,ndtw,goat_subgoal_sr,eqa_accuracy,baseline_delta_pp}]
workers[], candidates[], demos[], notes[], sync, health, links
```

`models.success_rate` remains null because aggregating heterogeneous task families without the full registered NavigationScore is misleading. Consumers use suite_metrics for comparisons. Confidence intervals and H/E qualification are deliberately absent until paired frozen evaluation data exists; do not synthesize them.

## Historical prompt lineage

`control/ingest_prompt_lineage.py` reads the actual `prompt-authoring-a1` and
`prompt-authoring-a2` hypothesis/comparison/decision artifacts. It verifies source
archive and prompt SHA-256 bindings, measures prompt bytes/characters inside the
sealed archives, and appends five candidate-only events to
`results/events/prompt-development-lineage-v1.jsonl`. Stable logical event IDs and
fixed source sequences make repeat ingestion a no-op. Changed historical source
content fails closed rather than replacing previously emitted facts.

The three nodes are `B0` (common-prompt development root), `P1-progress` (parent
`B0`, `retain_unpromoted_not_adopted`), and `P2-route-recovery` (parent `B0`,
`rejected`). Their cohort is `development_authoring`, `scored=false`, and
`formal_promotion=false`. No H/E node is synthesized. Comparison and decision
events retain their original explicit `at`; hypothesis time is null because the
source hypotheses do not record one. Import time is never substituted.

Additional candidate payload fields: `label`, `cohort`, `scored`,
`formal_promotion`, `hypothesis_at`, `hypothesis_time_status`, `decision_at`,
`decision_reasons[]`, `acceptance_rule`, `prompt{path,archive_path,sha256,bytes,
chars,tokens:null,length_source,verified}`, `source_archive{path,sha256,bytes}`,
`source_inventory{path,sha256,bytes}`, `artifact_provenance[]`,
`comparison_id`, `comparison_at`, `comparison_candidate`, `per_model[]`,
`trials[]`, `limitations[]`, and `usage_scope`. Per-model baseline/candidate
summaries preserve success counts, means, requests, known tokens, unknown usage
and coverage. Currency costs remain null, coverage zero, because these artifacts
do not provide priced request receipts. Trial summaries retain original start/end
times and receipt hashes. The projection retains event `history[]` and distinct
`comparisons[]`; no imported candidate event increments trial or usage counters.
Development candidates do not add formal metric rows or planned denominators.

## Prospective local condition

`run.baseline_candidate_id` selects the formal baseline identity (legacy default
`B0`). `run.benchmark_condition` declares the prospective run condition. Trial
admission/finish events carry `payload.benchmark_condition` (or envelope
`benchmark_condition`) with `condition_id`, `claim_scope`,
`official_equivalence`, `runtime_version`, and `geometry_policy`. Formal metric
rows and CSV retain this trial-bound label. The current run declaration never
retroactively labels older trials; absent trial bindings remain null. Baseline
deltas are withheld for differing or conflicting condition identities.

Public read APIs (no authentication or source filtering; explicit private listeners only): `/api/snapshot`, `/api/export.json`, `/api/export.csv`, `/api/health`, `/media/<media_id>`. Only GET/HEAD. No raw event, raw index, arbitrary file or private endpoint. Holdout is withheld by the common projection until `run.json.holdout_revealed=true`; root orchestrator controls this only at the registered reveal point.

Minimal media manifest: `[{"media_id":"demo-01","file":"demo-01.mp4"}]` at results/media/manifest.json. Playback never proxies DSH or simulator endpoints.


## Background Codex public projection

`reports/codex/index.json`: `{schema_version:1,generated_at,sessions:[...]}`. Session metadata: `review_id`, nullable `session_id`, `model`, `reasoning_effort`, `status`, `stage`, `started_at`, `ended_at`, `next_checkpoint_at`, `execution_mode`, `usage`, `transcript_available`.

`reports/codex/<review_id>.json`: the same metadata plus `messages:[{id,at,role,type,text,tool_name,command,output,status,usage}]` and `limitations:[]`. The supervisor owns sanitization and publication. It never publishes hidden reasoning, credentials, private prompts or holdout content before reveal. Dashboard accepts only indexed review IDs matching `[a-zA-Z0-9_-]{1,120}` and bounded regular files in that one directory. Unknown fields are excluded; explicitly private messages are never shown, even after holdout reveal. Metadata and missing history remain distinguishable from an available transcript.

`GET /api/codex` lists published review metadata; `GET /api/codex/<review_id>` reads that review. This is a readonly trace, without resume/stop/send-message controls.

## Actual stage and runtime presentation metadata

Generator `0.4.0` adds `execution`: `version=actual-stage-v1`, `stage_id`,
`declared_stage_id`, `stage_label`, `phase`, `source=run.json.stage_id`,
`clock_advances_stage=false`, `baseline{planned,admitted,completed,not_run}`,
`baseline_count_source`, `milestones[]`, and `limitations[]`. A milestone has
`id`, `label`, `state=current/observed/planned`, `detail`, and `evidence_source`.
Only an explicit registered stage selects `current`; observed admission or
terminal counts do not imply whole-stage completion, task success, or promotion.
No elapsed-hour threshold affects this projection. The UI renders a separately
labelled, collapsible planned timetable. Parallel track states preserve the
exact `run.json.tracks` values with source paths; missing values are unknown.

`run.monitoring` is a derived presentation, not a write back to `run.json`.
Its `primary_review` is bounded, whitelisted metadata from the fixed
`control/active-review.json`: review/session IDs, actual model/effort,
stage/status, mode and checkpoint timestamps only. It adds `source`,
`source_status`, `stage_matches_run`, `review_status`, and
`stale_run_monitoring_fields`. Missing authoritative review metadata clears the
displayed session and reports unavailable; terminal review state is not shown
as running. A later maintenance history entry does not replace the primary
review. Neither raw review content, PID, result objects nor hidden reasoning
are copied from this file. Phase-session producers remain untouched.

`run.dashboard` contains explicit private `listeners`, `bind_ips`, `urls`,
`authentication=none`, `source_restrictions=false`, `read_only=true`,
`source=dashboard/config.json`, `source_status`, `configuration_scope`, and a
remote-verification boundary. The production collector uses the same config
object loaded by the server at startup (`loaded_server_config`), so editing a
config file does not falsely announce a new live listener before restart.


## Development-task snapshot

report_snapshot.development and reports/development_snapshot.json contain the same versioned public projection. They never contribute to formal progress/suite_metrics or re-add costs already present in the request ledger.

Top level: schema_version, generator_version, cohort=development_authoring, scored=false, formal_baseline_unchanged=true, snapshot_id, generated_at, counts{terminal_task_trials,groups_with_results,models_with_results}, tracks[], groups[], in_progress[], sources[], limitations[].

Group: id, title, suite, kind(route/eqa/goat), status, condition, source{path,status,sha256}, candidate_promoted=false, decision, decision_author, matched_hardware, rows[]. A row contains model, arm, suite, status, terminal, admitted, released, outcome, metrics{success,spl,ne,path_length,ndtw,answer_accuracy,answered,successful_subgoals,full_subgoal_denominator,full_sequence_success}, primitive_steps, timestamps, usage{known_tokens,requests,unknown_requests,coverage,scope}, prompt{sha256,bytes,chars}, verification. Missing observations remain null. Runtime completed/timeout/model_incomplete is not task success.

GOAT retains full original sequence denominators rather than delivered subgoal count. Source descriptors are explicitly configured in dashboard/development-sources.json. Only bounded regular files below the run root are admitted; private/holdout/reviews paths and tagged holdout/private data are excluded. A registered job reaching SUCCEEDED without recovered task rows remains recovering_receipts with task_success=null.


Integrated benchmark producer `control/navigation_benchmark.py` emits native
receipt-bound trial_admitted/trial_finished events. Invalid terminals retain
`native_status`, `body_status`, `observed_success`, finite partial `metrics` and
actual `occurred_at`, but `scored=false`, `success=null`. Timeout plus true
success and model_incomplete successes cannot become valid completed successes.
`benchmark.integrated-trends.v1` is published separately at
`reports/integrated-benchmark-trends.json` by control/benchmark_trends.py. The
EvolutionSources consumer checks immutable freeze/collection/inventory hashes.
Complete suite/model pairs alone create selection_comparison points, with
evaluation-scope and candidate-source bindings, latest actual receipt time and
SR/SPL/nDTW/NE only where observed. Missing G1 does not block complete Habitat
suites. This adds no historical B0/P3 deployment flag or formal promotion.
