# Resource/data preflight and late scheduler release

The ordinary task queue now supports `preflight` before the existing outer-Codex
benchmark smoke. Configure it per `search.scopes[scope]`; it uses the normal local
command worker and does not add an agent, approval step, scheduler submission or
separate queue. Cluster selection, NAS validation and the command implementation
remain responsibilities of campaign preparation.

```json
{
  "preflight": {
    "executor": {
      "kind": "command",
      "argv": ["python", "/absolute/source/tools/self_evolution/resource_preflight.py", "--spec", "/absolute/immutable/spec.json"],
      "cwd": "/absolute/source",
      "timeout_seconds": 120,
      "gpus": 0
    },
    "max_attempts": 1
  }
}
```

The executor must be `command`, with nonempty `argv`, zero local GPU allocation
and no `remote` flag. Normal command-worker options such as `cwd` and `env_from`
apply; inline `env` is rejected by the existing store contract.
`require_result` is forced on. Missing, false, empty or `enabled: false` preflight
configuration preserves the previous smoke behavior. The direct form with
executor fields inside `preflight` is also accepted.

The deduplication identity is the scope plus SHA-256 of the sorted JSON preflight
configuration. It excludes candidate identity, so a passing deployment preflight
is reused by later candidates. Changed configuration creates a new task and smoke
dependency; prior results remain intact. Referenced files must be immutable, and
their content identity must be represented in configuration (for example a
versioned spec path or explicit manifest digest). The queue does not hash every
file named by a command. Set an explicit command timeout appropriate for the
existing campaign deadline; preflight does not extend that deadline.

The command writes the ordinary worker result to `SELF_EVOLUTION_RESULT_FILE`:

```json
{
  "outcome": "completed",
  "evaluations": [],
  "usage": [],
  "artifacts": {"resource_preflight": "/absolute/attempt/resource-preflight.json"},
  "release": {}
}
```

The referenced receipt is a JSON object, at most 2 MiB, with nonempty `checks`.
Checks may be an array of objects or an object keyed by check name. Every check
has an explicit string `status` and `details` (or `detail`). Only `pass`, `passed`
and `not_required` unlock smoke. Campaign commands must include their required
GPU availability/suitable-cluster and dataset/runtime checks; the generic queue
does not invent or execute those checks.

```json
{
  "checks": {
    "gpu_capacity": {"status": "passed", "details": {"cluster": "selected-cluster", "evidence": "/absolute/receipt.json"}},
    "dataset_runtime": {"status": "passed", "details": {"manifest": "/absolute/manifest.json"}}
  }
}
```

A non-completed worker outcome preserves its original failure and blocks only
dependent tasks in that scope. A completed result with missing/invalid/failing
checks becomes `INVALID_PREFLIGHT_RECEIPT`. Preflight never produces benchmark
observations. Normal queue dependencies enforce `preflight -> smoke -> evaluate`,
including directly enqueued smoke. The existing outer Codex smoke verdict is
still required separately.

`dashboard.json.resource_preflight.checks` contains the current fingerprint per
scope, including explicit pending scopes; `history` retains earlier task facts.
Rows expose `task_id`, `scope`, `fingerprint`, `state`, `checks`, `failure`,
`evidence`, `blocks_smoke` and `updated_at`. The Dashboard adds resource/data
preflight before the seven existing milestones and preserves all existing pages.

When an md-ak attempt ends `external_blocked` without confirmed release, the
controller can reconcile its persisted concrete job identity. It runs only
`md-ak detail --job <original-id>`, at most six times per attempt, at least 300
seconds apart, with each call bounded to at most 30 seconds. Counts and the next
eligible time persist across controller restarts. Missing identity cannot trigger
a submission. Malformed journals and mismatched responses cannot free capacity.

The original attempt result, first failure and scheduler journal remain unchanged.
Additional evidence goes under `attempts/<attempt>[/body]/reconciliation/<n>` and
`remote_reconciliation:<attempt>` store metadata/events. Only an observed terminal
scheduler state frees the reservation. The task becomes unavailable (or cancelled
after campaign stop/finish), never retried by reconciliation. The Dashboard uses
matching attempt/job evidence to show release separately from the failed outcome.
Exhausting the read allowance leaves unconfirmed capacity reserved.

The campaign deadline still stops experiment dispatch. An already running
controller may remain alive for this bounded read-only cleanup after that point;
it does not extend experiment time or restart finished evaluation. GPU/workload
diagnostics remain in failure/result context and suppress source-repair proposals
for those infrastructure faults.

Validation uses local fixture commands and synthetic scheduler replies. It proves
queue ordering, reuse, isolation, release reconciliation and projection contracts;
it does not establish actual cluster availability, native smoke success or a
navigation improvement.
