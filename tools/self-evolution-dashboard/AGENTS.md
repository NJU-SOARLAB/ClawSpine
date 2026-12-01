# Evolution Dashboard — reusable package after the completed 72-hour run

## User correction 2026-09-23 (takes precedence)

Restore real controller conversation and model integrity checks through the existing task table. The server may submit explicitly requested messages/checks through its narrow controller bridge; ordinary page GETs never trigger paid work. The controller remains the only experiment task scheduler. Read-only SQLite views and original Dashboard components are supported. Remove assistant-imposed spending/token/GPU-hour budget gates for future execution; retain measurement, cancellation, concurrency and operation failure timeouts. Preserve finished experiment results; serving chat or detection does not resume old benchmarks. Full multi-stage progress, original interactive features and videos must be tested functionally, not replaced with placeholders.


## Current v2 and archive defaults (2026-09-21; takes precedence below)

- New runs use `RUN_ROOT/evolution.json` with schema `self-evolution.v2`.
  The dashboard reads only `reports/evolution.json`. The controller owns the
  single `state.sqlite` task/fact store; the dashboard must not open it, create
  a collector, start oversight/integrity/model monitors, or mutate run state.
- Existing `run.json` runs default to archive-only presentation from the saved
  `reports/report_snapshot.json`. No legacy collector, database writes, model
  calls, background scans or interactive oversight routes are started.
  `reports/oversight_snapshot.json`, if explicitly exported, is the public
  read-only conversation archive; never reconstruct it from private raw logs.
- `SELF_EVOLUTION_ARCHIVE_ONLY=1` forces that archive behavior. Legacy interactive
  compatibility is available only with explicit `SELF_EVOLUTION_LEGACY_INTERACTIVE=1`
  and without the force-archive setting. Do not enable it for the ended 72-hour
  experiment. It is not part of the v2 workflow.
- Bind to `0.0.0.0:8895` by default, with no authentication or source allowlist.
  Do not create public forwarding or proxies. Frontend polling only reads the
  shared projection; it must never trigger paid work.
- Historical instructions below about `run.json` writes, Model Integrity and
  live collectors describe legacy opt-in compatibility only. They do not impose
  admission reviews, integrity model calls or additional controllers on v2.

The 2026-09-17 navigation experiment has ended. This package is now maintained
inside the ClawSpine main repository at tools/self-evolution-dashboard; it is
not an active experiment worktree or a standalone Git repository. Preserve
concurrent changes, original run evidence and raw historical outcomes. Do not
restart the archived experiment, workers or paid monitors during package work.

Runtime state, node_modules, secret files and raw logs are not tracked. Keep
credentials in their existing sources and pass them only in memory. Back up
SQLite using its backup API. Server startup requires explicit RUN_ROOT pointing
to an existing experiment directory with run.json; it must never infer the
repository parent as writable runtime storage.

Use Node 24 (local node_modules/node/bin/node when installed). npm test runs the small current-dashboard acceptance suite. Run a relevant group
with `npm test -- model-billing controller-actions`; `npm run test:full` retains
historical and cross-module regression coverage for broad migrations. Do not run
the full historical suite for ordinary layout or copy changes. RUN_ROOT=/absolute/run npm run test:run runs the
separate historical run assertions read-only against that run; absence of
RUN_ROOT is an error, not a skip. No test may call paid APIs. Browser/manual
scripts under test/ are historical opt-in diagnostics; they are not the default
suite and must be reviewed before running against a live service.

Model Integrity policy: GPT-6 only. Identity and serving checks are independent.
An isolated complete AIG token-delta estimate warning is advisory; preserve raw
upstream evidence. Actual stream/context/rewrite failure or ModelTrace full
mismatch still blocks. Ignore missing-provenance historical observations before
the configured cutoff, never relabel them verified. New evidence still needs a
valid route binding. Keep token-page details concise; full diagnostics belong on
the dedicated Model Integrity page. See INTEGRITY.md for details.
