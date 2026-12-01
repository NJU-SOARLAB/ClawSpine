# @clawspine/core

Framework-neutral domain core for ClawSpine. This package owns robot-side safety
state, blackboard state, event buffering, resource arbitration, and the single
tool-execution pipeline. It deliberately has no runtime dependency on an agent
harness, ingress adapter, ROS client, transport, or model provider.

The domain API exposes named priority tiers only. Their internal ranks are
`emergency=0`, `safety=10`, `operator=20`, `low-reflex=30`, `mission=40`,
`high-reflex=50`, and `background=60`; smaller ranks win. A trusted server maps
authenticated roles to a tier. Wire-supplied tier or numeric priority values
must never be accepted as authority.

Startup validation and `FAIL_STOP` recovery are deliberately conservative.
Startup and an operator reset stay in `BOOTING` until five consecutive healthy,
side-effect-free probes at one-second intervals succeed. Fail-stop recovery
uses the same five-probe threshold to enter `RECOVERING`, followed by a
two-second idle hold before `ACTIVE`. Failed probes reset the streak but do not
latch an emergency stop. There is no public transition that can bypass boot
validation; callers drive it through `SafetySupervisor.runBootValidationProbe()`.

`SafetySupervisor` coordinates that state machine with health probes and the
execution service. It calls the independent hardware stop synchronously before
requesting ordinary tool cancellation, reasserts idle during recovery, and
never auto-recovers `ESTOP_LATCHED`.

`InMemoryMissionDomainStore` is the Harness-neutral authoritative mission
store. It gives each `robotId`/`missionRunId` record optimistic revisions,
idempotent creation, immutable terminal states, defensive JSON snapshots and a
bounded terminal-history retention policy. Harness sessions may reference the
mission ID, but must not replace this domain truth.

`PrincipalAclGuard` is the fail-closed authorization guard for
`ToolExecutionService`. Construct it from principals established by the server
authentication boundary and explicit grants over principal IDs/roles, robots,
tool names and classifications. The guard verifies that invocation roles and
kind exactly match the trusted principal registry. Never populate that registry
from invocation payloads, and never use `priorityTier` as authorization.

Tool handlers are cooperative: when `ToolExecutionContext.signal` is aborted,
they must stop physical work promptly and settle their promise. The service
keeps the logical resource lease until that promise settles; cancellation only
requests a stop and never forges proof that the actuator has drained. A
preempting command waits at the same drain barrier before its handler starts.
Non-cooperative physical I/O must be isolated by its adapter because a logical
cancellation cannot forcibly stop arbitrary external side effects.

Resource arbitration honors `preemptible` strictly, including for an
`emergency` priority tier. Physical emergency-stop and fail-stop signaling must
use the independent safety channel and must never wait for an ordinary tool
lease.
