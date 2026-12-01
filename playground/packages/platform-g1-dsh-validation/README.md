# `@clawspine/platform-g1-dsh-validation`

Validation-only DeepSeek Harness rc.6 plugin for the G1 acceptance path. It
registers one credential-free scripted LLM adapter (`clawspine-validation-offline` /
`scripted-g1-v1`) with `text` and `image` input support, and binds the
`reasoning`, `maintenance`, `vision`, and `fast-safety` roles to it. It does not install a
DeepSeek route, API key, remote WebSocket robot adapter, or physical tool
authority.

The persistent Agent `validation-operator` uses preset
`clawspine-validation-operator` and the stable Session identity derived from
`g1-unit-01 + validation-operator`. It owns only
`run_navigation_validation`. That tool emits a correlated
`navigation.requested` event; domain-tools dispatches it to the real
`hr-navigation` Agent and its `navigation_complete` terminal channel. The
scripted Navigation turn reads camera/depth/pose, walks by body-relative x/y,
turns by the requested relative number of degrees, then refreshes final
pose/RGB/depth before committing the terminal. Safeguard receives compact
host-captured evidence and commits `safety_verdict` in one step; it has no
physical principal or model-visible sensor/actuator tool.

## 在 DSH Web 里下命令

The plugin logs a machine-readable `clawspine.validation.operator-ready`
record containing `sessionId`, `preset`, and `resultPath`. In DSH Web, open the
session whose preset is `clawspine-validation-operator`, then send exactly:

```text
导航验证 x=0.25 y=0 turn=15
```

`x` and `y` are body-relative metres; `turn` is a relative turn in degrees
performed after walking. Bounds are `[-2, 2]` metres per component and
`[-180, 180]` degrees. The same persistent session accepts later followups.
There is no claimed stable Web deep-link ABI in rc.6: use the Web session list
or query the normal session list API and match the logged `sessionId` /
`agentPreset`. The operator is not a background-only autorun.

## Result contract

Every valid command atomically replaces the configured `resultPath` (default
`/tmp/clawspine-navigation-validation-result.json`) with protocol
`clawspine.navigation-validation.result.v1`. A passing result requires all of:

- `ok === true`
- `status === "arrived"`
- `navigation.executionStatus === "succeeded"`
- `navigation.canonical.status === "arrived"`
- telemetry synchronized with Safety `ACTIVE` and no final resource locks

The file also contains the operator Session ID, correlated command/run IDs,
the full latest telemetry snapshot, and root-relative opaque `rgb`/`depth`
media URLs when the DSH UI Host is installed. No attachment ID, filesystem
path, base64 payload, or credential is exposed.

## Real acceptance versus portable smoke

`useFakePlatform` defaults to `false`. This is the only valid Isaac acceptance
mode: `@clawspine/platform-g1-dsh` loads production `rclnodejs` sensors and the
external 1 s watchdog is the sole actuator publisher. The isolated profile
must install exact `rclnodejs@2.1.1`, explicitly allow and rebuild its native
scripts after sourcing ROS 2 Humble, verify generated geometry/sensor/nav
messages, and use `NODE_OPTIONS=--preserve-symlinks` for linked local packages.
The validation provider publishes the selected production/fake platform factory
as a Cordis service; the validation target has an explicit injection dependency
on it, so row ordering cannot race platform construction.

`useFakePlatform: true` is an explicit no-ROS smoke mode only. It supplies
deterministic sensor frames and an in-process test actuator so the real DSH
Agent loops and G1 low-reflex handlers can run on portable CI. It must never be
used as evidence for Isaac/ROS/watchdog acceptance.

Run the package gates with pinned pnpm 11.7.0:

```bash
corepack pnpm@11.7.0 --filter @clawspine/platform-g1-dsh-validation typecheck
corepack pnpm@11.7.0 --filter @clawspine/platform-g1-dsh-validation test
corepack pnpm@11.7.0 --filter @clawspine/platform-g1-dsh-validation build
```

The E2E test mounts the public rc.6 AgentLoop, JSONL persistence, the real
Safeguard/Navigation plugin contracts, domain dispatcher, G1 semantic tools,
image attachments, and terminal result registry without network access.
