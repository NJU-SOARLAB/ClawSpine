# `@clawspine/mission-operator`

Narrow, optional DSH Web command ingress for ClawSpine Mission runs.

This plugin deliberately does **not** make `mission-agent` an operator Agent.
It registers a separate `mission-operator` Agent whose only tool is
`submit_mission`. Its model-visible schema contains only `objective` and an
optional untrusted `context` object. The tool derives the robot, principal,
Session, deadline, command ID, and a fresh UUIDv4 run ID on the trusted host,
then calls the in-process
`clawspineDomainTools.submitMission` service. The existing domain dispatcher
creates/replays the durable MissionStore record and drives `mission-agent`
through a typed Supervisor dispatch. It therefore cannot bypass MissionStore,
typed terminal results, HR proxy scopes, or cancellation.

One native DSH Web turn may make one **valid** `submit_mission` attempt. Pure
argument validation precedes the gate and any host UUID or Mission creation.
An explicit `MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA` failure may be corrected
for the same user request; it is not a dispatched Mission or a physical retry.
The native reader independently reproduces the parameter violation and checks
the model-call/host-error provenance before accepting such a correction.
Any valid attempt consumes the claim permanently for that turn, including a
later permission rejection, domain failure, cancellation or unsuccessful robot
outcome. The plugin shares
an execution-token-aware one-shot gate between the pre-dispatch Tool Guard and
the tool body, so sibling calls in one Assistant message cannot create a second
Mission even when a timeout wrapper derives a per-call signal. After a materialized
domain result, the real native model consumes it and reports that Mission's
outcome in the same turn; the tool does not forcibly conclude the turn. The
original-turn signal claim remains after token cleanup, so this explanatory
step cannot submit another Mission. A later clear user imperative is a new
authorization for one fresh Mission, not an automatic retry of the old one.
Tool errors and cancellation
remain native DSH failures; the caller-owned `exec.signal` is forwarded to the
domain dispatcher and work must quiesce before the tool settles. Client-supplied
run IDs are rejected rather than treated as replay keys.

The main DSH bundle installs this plugin disabled. The G1 in-process overlay
may enable its Cordis row, but no Web command surface exists until a deployment
also opens `mission-operator` for the robot:

```yaml
- id: clawspine-mission-operator
  disabled: false

- id: clawspine-platform-g1-dsh
  config:
    agents:
      - pluginId: mission-operator
        mode: restore-or-create
      - pluginId: mission-agent
        mode: restore-or-create
```

`mission-operator` has no platform principal mapping and no sensor or actuator
allowlist. The submitted Mission receives a server-authored Agent principal;
the downstream Mission/HR Agents continue to use their own least-privilege
platform principals. If the durable domain service or Mission Agent is absent,
submission fails closed.
