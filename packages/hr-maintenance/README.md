# @clawspine/hr-maintenance

Native DSH High Reflex robot-health Agent plugin using the dedicated `maintenance` model role. It sees
only health, diagnostic, maintenance-scheduling, and idle capabilities and
commits `hr_result({ runId, status, result, reason })`.

Idle Web advisory turns may call only `read_health_metrics`. `run_diagnostics`
remains available inside a trusted typed HR run because a remote deployment may
implement diagnostics with side effects; the generic Agent never assumes it is
a read merely from its name.
