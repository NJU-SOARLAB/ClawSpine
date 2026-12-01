# @clawspine/dsh-adapter

This is an **optional remote Protocol v2 composition**, not the native RSI
entry point. The old Python server no longer ships in this repository. A caller
must supply and qualify its own compatible robot endpoint. The explicit HR
policy contract below belongs only to that optional composition; use the
[native architecture](../../docs/migration/ARCHITECTURE.md) for current startup.

Native DeepSeek Harness bridge for ClawSpine Protocol v2. It supplies six
Cordis services (`clawspineRuntime`, `clawspineTools`, `clawspineEvents`,
`clawspineSafety`, `clawspineTelemetry`, and `clawspineAgents`) while leaving
the agent/model loop entirely owned by DSH.

Every configured `(robotId, pluginId)` has an isolated WebSocket client and a
server-established principal. Authentication is accepted only as the name of
an environment variable containing the bearer token; a literal token is not
part of the configuration schema. This bridge sends the resolved credential in
the authenticated handshake, not an unresolved credential reference. The default
endpoint is loopback and the default connection list is empty.

Agent sessions default to `openMode: restore-or-create`: the DSH persistence
boundary first resumes the stable `(robotId, pluginId)` session, and creates it
only when persistence proves that id does not exist. An existing session whose
resume fails is never overwritten. Deployments may explicitly select strict
`create` or `resume` for provisioning/migration workflows.

`clientId` and `principalId` are separate deployment-fixed values. `clientId`
is a key in the server's `CLAWSPINE_ADAPTER_PRINCIPALS` policy map;
`principalId` is the `principal_id` that the adapter requires in `hello_ack`.
Neither value can be supplied or changed by model tool arguments. For example:

```yaml
agents:
  - pluginId: hr-safeguard
    robotId: robot-g1-01
    clientId: dsh:hr-safeguard:robot-g1-01
    principalId: agent:safety-g1-01
    tokenEnv: CLAWSPINE_SAFEGUARD_TOKEN
```

The corresponding server policy entry uses the client id as its key and must
return the expected principal with a safety role:

```json
{
  "dsh:hr-safeguard:robot-g1-01": {
    "principal_id": "agent:safety-g1-01",
    "roles": ["agent", "safety"],
    "token_env": "CLAWSPINE_SAFEGUARD_TOKEN",
    "allowed_tools": [
      "get_imu",
      "get_joint_states",
      "get_pose",
      "zero_and_stand",
      "resume_from_fail_stop",
      "safety_verdict"
    ]
  }
}
```

`allowed_tools` is an authoritative server-side principal ACL (exact names, or
`"*"` only for an explicitly trusted deployment). Client-side Agent allowlists
and aliases are defense in depth and never replace that server check. Reserved
safety-control tools must also be named explicitly for the Safeguard principal.

Robot execution tools always cross Protocol v2. The adapter maps DSH semantic
tool names onto transitional G1 names, aggregates sensor reads where required,
and reports optional maintenance tools as unavailable unless a deployment maps
them explicitly. Mission `invoke_hr_*` tools call the DSH Agent supervisor and
never masquerade as robot tools.

Both `invoke_hr_navigation` and typed `navigation.requested` events dispatch
the complete request through Navigation's virtual `navigation_goal` entry.
This entry is not a registered robot tool or a Web advisory capability;
`read_pose` remains a read-only sensor tool mapped to remote `get_pose`.

Every semantic DSH definition is atomically paired with provider-owned Core
security metadata. Only aliases whose entire remote route is demonstrably
read-only are classified `read`; arbitrary deployment diagnostics and aliases
remain non-read and therefore cannot enter an idle Web advisory allowlist.

Safety recovery is the framework-neutral `@clawspine/core` `SafetySupervisor`:
critical events take the deterministic stop path before steering Safeguard,
and disconnect, heartbeat, model, or loop failures enter fail-stop. Structured
`intent_event.*` audits have a hard 200 ms ceiling; absent, textual, malformed,
or late verdicts fail closed. This is the disabled transitional remote adapter
contract, not the final in-process G1 path, which uses asynchronous one-second
Safeguard HR liveness and no per-command LLM audit. After Core's five healthy probes and two-second
idle hold, the adapter must also receive a successful reserved
`resume_from_fail_stop` result; otherwise it immediately re-enters fail-stop.

Startup is `BOOTING`, not optimistically active. Each of the five one-second
boot probes includes authenticated connection health, a side-effect-free
structured Safeguard terminal run, drained prior executions, and every
RobotProfile critical topic. On the fifth probe the protected Safeguard
connection calls `resume_from_fail_stop`; local actuation remains closed until
that remote activation is acknowledged. Missing, unavailable, or stale topic
evidence fails closed.

The default critical-topic keys and ages are the full G1 RobotProfile ROS names
(`/g1/imu`, `/g1/joint_states`, `/g1/battery`, the RGB/depth/camera-info topics,
and `/odin1/odometry`). Protocol v2 `state.topicHealth` is a map keyed by those
wire names:

```json
{
  "topicHealth": {
    "/g1/imu": {
      "status": "fresh",
      "ageMs": 12,
      "maxAgeMs": 250,
      "missing": false,
      "stale": false,
      "available": true
    }
  }
}
```

If a transitional runtime uses another key, it must be mapped explicitly; no
short-name fallback is inferred:

```yaml
topicFreshnessMs:
  /g1/imu: 250
topicHealthAliases:
  /g1/imu: transitional_imu
```

Per-topic authenticated receipt times are tracked independently. An unrelated
state delta cannot refresh an IMU lease, and a same-revision full snapshot is
still accepted because topic-health clocks can change without a domain revision.
Only the deployment-fixed Safeguard connection feeds safety snapshots/deltas;
the same broadcast arriving on other per-Agent connections is ignored.

## Mission authority

Configuring `mission-agent` requires a host-provided `clawspineMissionStore`
implementing Core's `MissionDomainStore`. There is deliberately no production
in-memory fallback. The provider must be a single-writer, crash-safe store (for
example a versioned JSON snapshot written through temp-file + atomic rename, or
a transactional database) and must be installed before this adapter.

`mission.requested` requires `commandId`, `runId`, an absolute `deadlineMs`,
`expectedRevision`, and object `args`. Revision `0` creates a new running
mission; resume requires the exact stored revision. The Mission Agent terminal
result must contain exactly `{ missionRunId, state, summary }`; the adapter
commits it to the same authoritative store before publishing
`mission.committed` or `mission.blocked`. `read_mission_state` and
`update_mission_state` also use that store and optimistic `expectedRevision`;
DSH Session state is never treated as mission authority.

Only pure read tools opt into Harness parallel execution. Actuation, emergency,
idle, diagnostics, HR proxy calls, mission mutation, and unknown aliases are
explicitly exclusive.
