# `@clawspine/platform-g1-dsh-bundle`

Provider-neutral G1 deployment overlay for the main `@clawspine/dsh-bundle`,
targeting the exact DSH `0.1.5-rc.2` plugin ABI.
Apply the main bundle first and this overlay second. The overlay reuses the
main bundle's single ClawSpine DSH Runtime, explicitly disables its remote
`clawspine-dsh-adapter`, explicitly enables the main bundle's dormant
`clawspine-dsh-domain-tools` and scoped `clawspine-mission-operator` rows,
installs the in-process
`@clawspine/platform-g1-dsh` Cordis plugin, and starts it in observation-only
`shadow` mode with empty, fail-closed Agent and principal policies.
The bundle contains no model route, credential, OpenClaw adapter, Spatial RAG,
or active remote ClawSpine WebSocket adapter. Applying this overlay without
the main bundle is invalid because the required runtime/HR registrations would
be absent.
The bundle manifest also declares `@clawspine/dsh-domain-tools` directly so
the row cannot be enabled by an overlay whose package is absent.
It declares `@clawspine/mission-operator` for the same reason. Enabling that
row only registers the `submit_mission` ingress; the default empty Agent list
does not open its Session and the operator has no platform principal or
physical tool route. A deployment that wants Web Mission submission must add
both `mission-operator` and `mission-agent` as explicit `restore-or-create`
lifecycle entries.

A deployment must install/register its chosen Mission and HR plugins, configure
explicit `restore-or-create` lifecycle entries and a `safetyAgentPluginId`, bind
provider-neutral model roles, and add server principal mappings keyed by Agent
plugin ID. The runtime derives the stable Agent/Session ID from robotId+pluginId,
so those identities cannot be cross-wired. Without a structured
Safeguard Agent, the platform intentionally remains in BOOTING. Change `mode`
to `watchdog` only on the ROS 2
host after starting `clawspine-g1-watchdog`; that mode acquires the watchdog's
single actuator lease. Do not re-enable `clawspine-dsh-adapter` in this profile:
the overlay's enforced disable is what prevents duplicate semantic tools and a
second robot-runtime authority.
