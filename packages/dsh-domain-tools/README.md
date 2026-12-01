# @clawspine/dsh-domain-tools

Provider-neutral in-process Mission and HR domain tools for DeepSeek Harness
`0.1.5-rc.2`. This package depends only on `@clawspine/core` and
`@clawspine/dsh-runtime`; it imports no Protocol adapter, WebSocket client, G1
platform, ROS port, or physical handler.

It registers the exact tools already declared by the Agent plugins:

- Mission: `read_mission_state`, `update_mission_state`
- Mission-to-HR: `invoke_hr_safeguard`, `invoke_hr_maintenance`,
  `invoke_hr_navigation`, `invoke_vision_observer`
- Maintenance: `run_diagnostics`, `schedule_maintenance`

`enableManipulation: true` explicitly adds `invoke_hr_manipulation`, dispatching
the virtual `manipulation_goal` entry to `hr-manipulation`. It defaults to false,
so the original eight-tool set and six-Agent profiles are unchanged. Mission
must independently enable the same capability, and a trusted manipulation
backend must exist. The proxy returns the typed, receipt-verified terminal;
it owns no actuator, VLA action-chunk loop, or new event-dispatch route. The
global `proxyTimeoutMs` default remains 30000 ms; an opt-in deployment may select
a larger explicit whole-episode budget while preserving caller cancellation.

Every call resolves its active DSH Session back to `robotId + pluginId` and
rechecks that plugin's `toolAllowlist`. HR proxies dispatch only through the
DSH-owned Supervisor; they do not acquire robot resources or create another
physical authority. Unload aborts pending proxy/request runs and unregisters
all definitions.

Mission reads, writes, schedules and mission terminal commits use the optional
host `clawspineMissionStore`. Missing durable authority fails each affected
call with `MISSION_STORE_UNAVAILABLE`; there is no in-memory fallback. This
allows a dormant/default G1 profile with `agents: []` to boot without silently
creating state. `run_diagnostics` similarly requires a synchronized
`clawspineTelemetry` snapshot and fails closed when none exists.

`schedule_maintenance` stores a work record under
`maintenance:<scheduleId>` in the same durable domain store. Revision zero is
an idempotent create; later changes require exact optimistic revision. It does
not command the robot.

The `clawspineDomainTools` service also exposes `dispatchRobotEvent()` for an
in-process platform to turn `mission.requested`, `maintenance.requested`,
`navigation.requested`, or `vision.requested` into a real correlated terminal
Agent run. Mission dispatch performs durable begin, strict `mission_commit`
parsing, and an expected-revision store update before emitting the result. An
exact same-run replay is verified against the store's original-create
fingerprint; a terminal record is returned without another Agent turn, while a
different payload fails with `MISSION_ID_CONFLICT`. This remains correct when
Mission tools changed the live record payload after creation.

```sh
pnpm --filter @clawspine/dsh-domain-tools verify
```
