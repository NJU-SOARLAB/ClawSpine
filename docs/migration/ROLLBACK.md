# Migration rollback

Rollback is whole-runtime and restart-based. Two Agent hosts must never control
the same robot concurrently.

1. Stop the current DSH profile and confirm its adapter/in-process composition
   is closed.
2. Confirm all active Invocations have drained and the G1 watchdog is holding
   zero velocity/stand.
3. Release the actuator-authority lease.
4. Start a separately deployed, safety-qualified previous runtime in shadow
   mode and verify topic freshness and the live ROS publisher graph.
5. Acquire the authority lease for exactly that one runtime, then perform its
   own structured Safety activation.

The retired Python Agent core is no longer shipped on `main`; no local
`--legacy-agent-core` fallback exists. Recovering old code from Git history is
not hardware qualification. Any separately deployed prior runtime must pass its
own authority, stop and telemetry checks before receiving control.

Do not copy raw legacy conversation events into a Harness Session. Restore
domain IDs and an approved summary into a new Session instead.

Before any Harness upgrade or rollback, snapshot its Session store. Session
format v0 has no supported general migration path, so incompatible logs must
fail closed rather than being silently rewritten.
