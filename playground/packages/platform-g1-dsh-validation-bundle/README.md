# `@clawspine/platform-g1-dsh-validation-bundle`

Apply this validation overlay after the main `@clawspine/dsh-bundle` and
`@clawspine/platform-g1-dsh-bundle`. It:

- keeps `clawspine-dsh-adapter` disabled and enables in-process domain-tools;
- disables the G1 overlay's original shadow row;
- binds reasoning/maintenance/vision/fast-safety to the offline scripted model;
- points DSH's Web-composer admission selection at that same offline route;
  every actual Agent request is still restored to its locked semantic
  `modelRole` by `clawspine-dsh-runtime`;
- makes the replacement platform explicitly inject the validation provider's
  selected production/fake factory (YAML row order alone is not a lifecycle
  dependency);
- reinserts `clawspine-platform-g1-dsh-validation-target` in `watchdog` mode;
- opens `mission-operator`, `mission-agent`, `hr-safeguard`, `hr-maintenance`,
  `hr-navigation`, and `vision-observer` as persistent restore-or-create
  Sessions, so DSH Agent Workspace exposes Mission and every bundled HR;
- grants G1 physical routes only to Maintenance, Navigation, and Vision
  Observer through server-side least-privilege principals. Safeguard emits
  correlated verdicts; it has no physical principal, like Mission Operator
  and Mission Agent;
- holds Robot View RGB/depth URLs for 60 seconds with the existing loopback,
  opaque-token, `no-store` Host boundary.

The acceptance default explicitly sets `useFakePlatform: false`. The bundle
targets the exact DSH `0.1.5-rc.2` host and browser API. It
has an exact `rclnodejs@2.1.1` dependency, but the isolated real profile must
also authorize/rebuild the native package after ROS setup; a skipped install
script is a hard preflight failure.

The static bundle intentionally leaves `clawspine-mission-store-json` inert so
it never writes a shared `/tmp` authority file. The one-click launcher adds a
final run-owned patch with an absolute `mission-store.json` beside its
`validation-result.json`; this makes Web `submit_mission` durable for that run
without sharing Mission truth between acceptance runs.

## One command

From the sibling main repository, the supported real Isaac entry point is:

```bash
cd ../ClawSpine
scripts/validate_dsh_isaac_navigation.sh --goal 0.5,0,30
```

The launcher creates an isolated DSH home/profile, installs the main/G1/
validation package closure, starts Isaac and the external watchdog, starts DSH
Web, waits for the correlated terminal JSON, validates terminal odometry and
media responses, and performs zero-and-stand cleanup. Its final profile patch
must override these exact rows rather than relying on YAML environment
interpolation:

```yaml
- id: clawspine-mission-store-json
  config:
    path: /absolute/run/mission-store.json
    completedRetention: 1000

- id: clawspine-platform-g1-dsh-validation
  config:
    autorun: true
    robotId: g1-unit-01
    resultPath: /absolute/run/validation-result.json
    x: 0.5
    y: 0
    turn: 30
    deadlineMs: 30000
    startupTimeoutMs: 120000
    sensorRefreshMs: 50
    useFakePlatform: false

- id: clawspine-platform-g1-dsh-validation-target
  config:
    mode: watchdog
    watchdogSocketPath: /absolute/run/g1-watchdog.sock
    agents:
      - pluginId: mission-operator
        mode: restore-or-create
      - pluginId: mission-agent
        mode: restore-or-create
      - pluginId: hr-safeguard
        mode: restore-or-create
      - pluginId: hr-maintenance
        mode: restore-or-create
      - pluginId: hr-navigation
        mode: restore-or-create
      - pluginId: vision-observer
        mode: restore-or-create
    safetyAgentPluginId: hr-safeguard
    principals:
      - pluginId: hr-maintenance
        principalId: agent:g1-maintenance
        kind: agent
        roles: [maintenance]
        toolAllowlist: [read_health_metrics, idle_robot]
        classifications: [read, emergency]
        priorityTier: high-reflex
      - pluginId: hr-navigation
        principalId: agent:g1-navigation
        kind: agent
        roles: [navigation]
        toolAllowlist: [read_camera, read_depth, read_pose, walk, turn, idle_robot]
        classifications: [read, actuate, emergency]
        priorityTier: high-reflex
      - pluginId: vision-observer
        principalId: agent:g1-vision-observer
        kind: agent
        roles: [vision]
        toolAllowlist: [read_camera, read_depth, read_pose]
        classifications: [read]
        priorityTier: high-reflex
    retainRawMedia: false
```

Cordis patch entries with an existing `id` replace that row's whole `config`;
therefore the dynamic launcher must repeat every field above. A socket-only or
result-only override silently drops Agent lifecycle, principals, and safety
policy and is invalid for acceptance.

DSH logs `clawspine.validation.operator-ready` with the persistent operator
`sessionId`. Open that Session in DSH Web and send, for example:

```text
导航验证 x=0.5 y=0 turn=30
```

This manual followup and autorun use the same Agent, tool, domain event,
Safeguard audits, Navigation terminal contract, and atomic result file.
Agent Workspace additionally shows the six product labels `Mission Operator`,
`Mission Agent`, `Safeguard HR`, `Maintenance HR`, `Navigation HR`, and
`Vision Observer HR`. Each maps to a separate stable `robotId + pluginId`
Session and native Trajectory. `Validation Operator` remains a seventh,
acceptance-only driver for the deterministic navigation command above.

For a portable offline boot smoke only, add a final disposable patch setting
`useFakePlatform: true`; do not start or claim the ROS/watchdog acceptance path.
