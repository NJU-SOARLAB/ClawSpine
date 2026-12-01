# Package map

Packages are workspace modules, not a requirement to load every module into each
experiment. The native launcher composes the thin path; older TS HR profiles are
explicit alternatives.

## Native foundation

| Package / location | Responsibility |
| --- | --- |
| [`@clawspine/core`](../../packages/core/README.md) | Framework-neutral factual state, events, resources and execution/cancellation contracts |
| [`@clawspine/dsh-runtime`](../../packages/dsh-runtime/README.md) | DSH ABI facade, native robot/module services and optional agent composition support |
| [`@clawspine/dsh-ui`](../../packages/dsh-ui/README.md) | Native robot sidebar, docked Dashboard, cameras, depth/point cloud and human controls |
| `playground/packages/platform-g1-*` | Platform-specific simulator / ROS integration, sensor and controller adapters |
| `scripts/rsi/` | Native session setup, environment context, settings, lifecycle and recording helpers |

The G1 URDF and meshes remain under `dashboard/assets/` for existing deployment
paths. The old standalone dashboard application no longer ships there.

## Optional compositions

| Package | Responsibility |
| --- | --- |
| [`dsh-bundle`](../../packages/dsh-bundle/README.md) | Profile composition |
| [`dsh-domain-tools`](../../packages/dsh-domain-tools/README.md) | Mission state, diagnostic/scheduling and typed delegation tools |
| [`mission-operator`](../../packages/mission-operator/README.md) / [`mission-agent`](../../packages/mission-agent/README.md) | Explicit Mission ingress/coordinator compositions |
| [`mission-store-json`](../../packages/mission-store-json/README.md) | Optional durable Mission-domain store |
| [`hr-safeguard`](../../packages/hr-safeguard/README.md) / [`hr-maintenance`](../../packages/hr-maintenance/README.md) | Observable responsibility-specific agent compositions |
| [`hr-navigation`](../../packages/hr-navigation/README.md) / [`hr-manipulation`](../../packages/hr-manipulation/README.md) | Navigation/VLA compositions used in earlier experiments |
| [`hr-whole-body`](../../packages/hr-whole-body/README.md) | Earlier opt-in whole-body HR experiment; not the native RSI entry point |

These are retained TypeScript research modules, not the removed Python Agent
core. New responsibilities may be ordinary skills, plugins or subagents; they do
not need to subclass an HR hierarchy.

## Transport libraries

| Package | Responsibility |
| --- | --- |
| [`adapter-protocol`](../../packages/adapter-protocol/README.md) | Host-neutral Protocol v2 schema, codecs and media contract |
| [`adapter-client`](../../packages/adapter-client/README.md) | Instance-scoped WebSocket client, reconnect and correlated results |
| [`dsh-adapter`](../../packages/dsh-adapter/README.md) | Optional remote Protocol v2 DSH bridge; not loaded by the native in-process path |

Keeping a transport schema does not keep a retired agent-host implementation.
No Python robot server or channel-adapter package is installed by the workspace.
