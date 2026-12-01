# GPT-6 Model Integrity Guard

## Current automatic checks (2026-09-28; supersedes cadence and route details below)

The canonical `ai-routes.toml` configures `[integrity_monitor]`: enabled, 1800-second
interval, 1200-second operation timeout, `require_activity=false`. The existing
controller queue owns each check. Script/root/profile are bound at runtime; an
explicit argv targeting another run is rejected. A currently pending check is
never overlapped; failures wait for the next scheduled interval, and explicit
stop/deadline/deployment drain remain respected. Dashboard reads do not enqueue.

Periodic Quick runs one ModelTrace sample plus AIG Quick, without automatic Full
escalation. The actual controller model/effort override the named profile's model
default while the provider and credential binding must agree. Older model results
are retained but cannot attest a new model. The upstream bank is pinned at
`df3a0f9d3e054c0dc02d6d586686db8daf8fa7c8`, including GPT-6 Sol/Luna.

The Token/fees page includes a compact identity/service summary, cadence, last and
next check and observed probe tokens. A saved-sample history table is displayed inline; no navigation is required.
Each record keeps its actual timestamp, model, verdict and reported token usage. The former standalone navigation item is removed; `#integrity`
continues to open the integrated details. Probe tokens are counted once in RSI
orchestration model fees, not in navigation scores. The user-selected identity criterion accepts the probability of either individual Astra or Sol model
at >=80%; probabilities are never added. The threshold and each model probability appear with original
predictions. Lower-confidence samples remain pending review. These measurements
do not certify general intelligence.

## Controller-owned live monitoring (2026-09-26)

The current run may explicitly enable `evolution.json.integrity_monitor`.
The existing controller then submits Quick ModelTrace / AIG checks through its
single task table. Monitoring is disabled unless `enabled: true` is configured.
The configured interval is 30 minutes for the active deployment; subsequent
checks require new response activity on the bound controller route. Manual and
periodic checks share the same resource and do not overlap. Failures retain their
evidence and wait for the next interval rather than entering an immediate retry
loop. Stopping the run does not restart benchmark work.

`reports/integrity-monitor.json` publishes monitoring status separately from
`reports/integrity-current.json`, which retains probe evidence. Dashboard GETs
read these projections and never schedule probes. The page refreshes every five
seconds; this refresh rate is not the active probe frequency. Token accounting,
ModelTrace identity, AIG serving checks and optional fixed capability samples
remain distinct evidence, not a guarantee of unchanged general intelligence.

Explicit button submissions resolve `controller_command.python`, `.cwd` and
`.module` from the run at submission time. A standalone dashboard release must
not infer the controller checkout from its own parent directory. Enqueue failures
include only allowlisted diagnostic codes, never subprocess stderr or secrets.

## Current v2 manual checks (2026-09-23)

The current v2 dashboard restores explicit Quick / Full checks through the single
controller task table (`kind=integrity`). The page submits
`POST /api/integrity/check`; reads of `/api/integrity` only load
`RUN_ROOT/reports/integrity-current.json`. They do not load detector code, open
SQLite, start workers, or call models. The worker reuses the existing ModelTrace
and AIG adapters once per request, with no scheduler loop or automatic retry.
Quick runs a FAST fingerprint check plus AIG quick; suspicious FAST results keep
the original full-confirmation behavior. Full requests the existing full modes.
PAMELA / QTest are not implemented by the pinned HTTP adapter and are not offered.

The controller may process explicit integrity and conversation requests after a
benchmark run has ended without resuming benchmark tasks. Probe evidence tables
share its `state.sqlite`, but add no task queue. Probe usage is retained separately
in the public projection and task result artifacts; it is not experiment usage.
Integrity verdicts do not gate benchmark execution or rewrite benchmark scores.

The worker reads the explicit `krill.config.toml` model/provider/Responses route
and its existing credential source. Credentials remain in memory; public route
binding includes the endpoint, configuration digest and credential SHA256 only.
The AIG service must be running on its configured private address. Missing
credentials, detector errors, interrupted workers and incomplete results remain
visible as failures or inconclusive evidence; they are never promoted to passes.

The sections below document historical opt-in collector operation and its old
eligibility policy. They do not enable periodic paid probes or benchmark gates
in the current v2 manual-check integration.

The running dashboard reuses its existing collector, SQLite index, immutable event
ledgers and React pages. Overview has a compact panel; Token and Model Integrity
show route epochs, independent status dimensions, structured AIG evidence, audit
history, and separate probe accounting. Collection runs every 30 seconds and the
browser refreshes every 10 seconds. Page reads never invoke a model.

Only `gpt-6`, `gpt-6-*`, `gpt-6.*` (optionally `openai/` prefixed) are in scope,
as configured by `target_model_prefixes`. Other models keep normal usage and
metrics, do not run probes, and are explicitly exempt from this integrity gate.
Exemption is not a verification verdict. Retained pre-scope-change integrity
records are not deleted and are excluded from the GPT-6 panel.

## Evidence and eligibility

- Identity: UNKNOWN / VERIFIED / SUSPECT / FAILED, from ModelTrace only.
- Serving integrity: UNKNOWN / VERIFIED / SUSPECT / FAILED, from AIG only.
- Provenance: STABLE / CHANGED / ANOMALOUS, from passive metadata.

Either effective FAILED dimension quarantines the epoch and the unverified interval since
its last known good verification. A successful check in the other dimension
cannot clear it. Both identity and serving integrity must be verified and
provenance stable before new results are eligible. Missing/inconclusive evidence
never passes. A single fast mismatch is suspect and escalates to 3 independent
queries. Fingerprint match confidence is a closed-set probability, not API
 authenticity probability.

Current policy treats a complete AIG result whose only failed finding is
`Prompt token delta risk check` as a **non-blocking accounting warning**, provided
the token request itself succeeded and every other probe category passed. That
upstream check estimates tokens as `max(1, len(prompt) // 4) + 12` and flags delta
above 200; it is not evidence that the model's identity or intelligence changed.
The adapter retains raw upstream score/verdict/findings. The separate local
admission policy produces VERIFIED + warning; real stream/context/echo failures
and high-confidence model mismatches still block.

Original responses and event bodies are never rewritten by this module. Separate
integrity tables retain immutable execution state plus current eligibility.
PROBATIONARY may be displayed for science with a flag but cannot evolve. Default
backend evaluator aggregation requires `eligible_for_self_evolution = true` for
in-scope runs. Suspect/quarantined runs are ineligible for science and evolution.
Successful recovery closes the quarantine interval without releasing old rows.
Local manual release requires a reviewer and reason and records the affected IDs.

## Runtime policy

| Trigger | ModelTrace | AIG |
|---|---|---|
| Ordinary experiment call | Passive metadata only | None |
| New GPT-6 route epoch | 1 query | quick |
| Periodic | 1 query; TTL expiry OR 100 successful calls, with new response activity and a 30-minute minimum interval | None |
| Passive anomaly or fast mismatch | 3 queries | quick |
| Local manual audit | 3 queries | quick |
| Explicit local advanced audit | 3 queries | full, if enabled |

The configurable identity TTL is 30 minutes. Expiry marks verification freshness
STALE while retaining the last positive identity result. The epoch and new results
remain PROBATIONARY until rechecked; the UI says “待复查”, never a new mismatch.
With new response activity, either TTL expiry or 100 successful responses triggers
one periodic check, no more often than once per 30 minutes. An inactive route does
not generate periodic traffic solely because time passed. Unconfigured routes are not contacted. Disabling AIG
does not fabricate a serving-integrity pass. Upstream full/PAMELA/QTest are never
automatic. The pinned upstream HTTP endpoint supports only quick/full; PAMELA and
QTest policy flags reserve optional manual capability but the installed HTTP
adapter reports them unavailable and fails explicitly, without fallback.

## AI-Infra-Guard sidecar

Upstream: https://github.com/Tencent/AI-Infra-Guard
Pinned revision: `f09b267fe3ba931ad7079f10f8becc245866dc64`.
API Checker reports version 1.7.0. Its unchanged upstream algorithms run in a
separate Python environment. No black-box probe implementation is copied into
the dashboard. `src/aig-adapter.mjs` owns HTTP/SSE, redaction and status mapping.
The adapter interface is `check({route, apiKey, algorithm, manual, onProgress})`.
A replacement can be injected into `IntegrityScheduler` independently.

Local deployment:

- Source: `/home/user/.cache/clawspine-aig-upstream`
- Environment: `/home/user/.local/share/clawspine-aig/venv`
- User service: `clawspine-aig-checker.service`
- Listen: **127.0.0.1:8000 only**; no dashboard proxy to the checker.
- Service example: `deployment/clawspine-aig-checker.service`
- Installed dependencies: `deployment/aig-requirements.lock`

`POST /api/v1/relay/check/stream` receives the key only in memory. The dashboard
persists allowlisted/redacted result fields, never raw SSE, request bodies or
upstream error text. SSE result+done are required for a pass; incomplete transport
cannot erase already observed failures. Keys are not put in CLI arguments.
The adapter accepts only literal loopback/private addresses, refuses redirects,
and limits stream size and duration. The upstream process runs with its own
normal target restrictions and warning-level logging.

Structured output includes score, overall_verdict, risk_level, findings,
test_info, best_model, optional fingerprint and all eight probe statuses when
available. AIG model claims are serving-path signals, never ModelTrace truth.
Upstream quick includes a generated summary (and extra signature requests for
Claude); we preserve upstream behavior, ignore its natural-language summary, and
render structured evidence locally. No extra dashboard summary call is made.

Cost has two independent groups. ModelTrace is recorded per request. AIG stores
checker invocations, upstream completed request counts from progress events,
reported audit input/output tokens and nullable USD cost. Upstream test_info is
not a complete bill: it can omit summary/signature/full sampling usage. Missing
cost is unknown, never zero. Probe records live outside experiment accounting;
usage events marked `request_purpose=integrity_probe` are also excluded.

## Configuration and local administration

The experiment profile is discovered automatically; no user-supplied route path is needed. For additional manually managed routes, edit `integrity.config.json` and restart only the dashboard service. Do not put
keys in the file. Exact route binding requires endpoint, requested model,
protocol, and key hash from call-time provenance, plus an in-memory key read from
the configured environment variable. Example route:

```json
{
  "base_url": "https://your-experiment-provider.example/v1",
  "model": "gpt-6-astra",
  "protocol": "responses",
  "api_key_env": "EXPERIMENT_GPT6_API_KEY",
  "verification_mode": "strict"
}
```

Environment values must be available to the dashboard service and to local admin
commands; never paste a key in shell command arguments or commit it. Call-time
usage metadata supports nullable provenance fields listed in `src/integrity.mjs`.
Hashes can be supplied by the provider boundary using `provenance(raw)` before
publishing events; never place a plaintext key into the ordinary event ledger.
Do not retrofit current keys onto historical calls with unproven identity.

```sh
node_modules/node/bin/node scripts/integrity-admin.mjs status
node_modules/node/bin/node scripts/integrity-admin.mjs verify EPOCH_ID
node_modules/node/bin/node scripts/integrity-admin.mjs verify EPOCH_ID full
node_modules/node/bin/node scripts/integrity-admin.mjs release EPOCH_ID REVIEWER 'reason'
node_modules/node/bin/node scripts/integrity-admin.mjs gate CANDIDATE_ID RUN_ID --commit
```

Default manual verification = ModelTrace FULL + AIG quick. The HTTP dashboard
remains unauthenticated/read-only, so paid actions and quarantine release are
server-local. The gate command returns exit 2 for PENDING_INTEGRITY or
REJECT_CONTAMINATED. Recheck immediately at commit time; do not reuse a prior
ELIGIBLE verdict. The gate records an authorization decision, not a Git commit.

## Automatic experiment-route discovery (2026-09-19)

The supervisor launches Codex with the explicit `krill` profile. Its route is
`https://api.krill-code.net/codex/v1`, model `gpt-6-astra`, Responses protocol,
reasoning effort `medium`. This differs from the default ChatGPT-auth profile.
The adapter reads `control/supervisor.json`, then the named `.config.toml` in the
configured Codex directory, checks model/provider/protocol agreement, and reads
the existing credential file referenced by that profile's `/usr/bin/cat` auth
command. It never reads default auth as a fallback, copies credentials, or starts
an agent/task fork. The route credential is used only in memory.

`codex_profile_discovery` is enabled. A dedicated, pinned Python environment is
configured for TOML parsing and ModelTrace, so systemd does not accidentally use
Ubuntu's Python 3.10 without tomllib/numpy. Changes in profile configuration or
credential digest create a new route epoch. Missing/mismatched configuration
removes the callable route and reports UNAVAILABLE.

Current route registration creates no fabricated experiment request. New own-
thread `token_usage_record` receipts, already extracted by the dashboard's usage
collector, feed the 100-call counter only when their model/provider match and
their response timestamp is after the binding time. Replayed response keys are
deduplicated. Provenance is explicitly labeled
`registered_own_response_and_observed_profile`: it is observed configuration plus
native response evidence, not a credential intercepted from each wire request.
Historical session summaries with missing provenance before the configured cutoff are ignored in integrity statistics and gating, never relabeled VERIFIED. New missing-provenance observations after the cutoff remain unknown and blocked.

First live check on 2026-09-18 UTC / 2026-09-19 CST:

- Epoch `7415c7ef-fb5b-43a5-ba3e-47ed35241e67`.
- ModelTrace FAST: GPT-6 Astra, 0.8326373; FULL: GPT-6 Astra, 0.9956471.
- AIG quick: score 75/100, `overall_verdict=risk`, `risk_level=low`.
- `token_delta` specialized risk check Failed; other seven probe categories Passed.
- Identity VERIFIED; serving integrity FAILED; aggregate QUARANTINED.
- ModelTrace: 4 requests, 17,164 reported input / 4,010 output tokens.
- AIG: 1 checker request, 10 upstream requests, 31,539 reported audit input /
  289 output tokens. USD costs unknown; AIG token coverage remains partial.

Policy correction requested by the user on 2026-09-19: the token-only heuristic
warning was reclassified without an API call. Current epoch is VERIFIED, identity
VERIFIED, serving integrity VERIFIED with a counting advisory. Previously blocked
bound rows were released with a POLICY_REASSESSMENT audit entry; immutable AIG
and verification records retain their original score, findings and timestamp.

This supports the claimed identity within ModelTrace's bank but is not a general
intelligence benchmark. The token-accounting warning is retained without portraying it as model substitution; the explicit user policy, not identity agreement alone, authorizes its non-blocking treatment.

Backend evaluator aggregation uses the gate. External authoring/optimizer scripts
that write changes outside the dashboard must call the local gate with their
explicit evidence run IDs; this read-only dashboard cannot intercept arbitrary
external commits. No claim is made that all external Codex edits are gated.
Official-baseline calibration is not connected; ModelTrace uses its pinned bank.

## Validation

Mock-only integrity tests: `node_modules/node/bin/node --test test/integrity.test.mjs test/aig-adapter.test.mjs test/codex-integrity-route.test.mjs test/integrity-policy.test.mjs`.
No paid API access is required. Full project tests: `node_modules/node/bin/node --test test/*.test.mjs`.
Build: `node_modules/node/bin/node build.mjs`.
UI smoke: `node_modules/node/bin/node scripts/integrity-ui-smoke.mjs`.
The project has no separate lint/typecheck scripts.

## Page responsibilities and persistence

Overview shows only current status/confidence and a detail link. Token shows a
single status/cost strip; detailed epochs, top-3 fingerprints, eight probes and
audits live only on Model Integrity. Opaque historical records do not inflate
unknown/error cards. Raw AIG evidence is inspectable in detail.

Source/configuration are committed to the standalone dashboard's local
`vln-self-evo` branch; no remote is configured. The developer ClawSpine checkout
and independent experiment checkout also use `vln-self-evo`. Keep this branch
until the 72-hour task including reporting/cleanup is complete. See
`BRANCH_POLICY.md`. Database files, dependencies and secrets are excluded from
Git; consistent SQLite backups live under `state/backups/`.

## Restart-safe verification scheduling (2026-09-19)

Migration 002 adds durable check ownership and excluded-summary IDs. A check holds
an atomic per-epoch claim with a 20-minute lease and owner PID. A second worker
cannot overlap it. Owner exit or lease expiry changes RUNNING to INTERRUPTED and
makes it recoverable without another 100 calls. Old attempts that have no matching
completion also recover. Only completed verification advances the checked-call
watermark; incomplete results retry after 5 minutes. Stale claim tokens cannot
publish results after replacement. Advanced AIG full is never replayed automatically.

ModelTrace attempts are inserted before the network request. Interrupted attempts
remain counted with unknown usage/cost, rather than disappearing from overhead.
Session/review summaries (codex-supervisor and cumulative-session events) remain
in normal accounting and raw ledgers, but are excluded from request-level integrity
statistics and cannot be used alone as verified evolution evidence. The collector's
own-thread response receipts remain the source of independent request counts.

匹配详情在页内展开本次或任一历史记录的全部模型概率；按单模型80%判断，0.6+0.2不算通过。
