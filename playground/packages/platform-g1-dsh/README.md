# `@clawspine/platform-g1-dsh`

Installable Cordis composition root for running one Unitree G1 in the same
process as `@clawspine/dsh-runtime`. It imports DeepSeek Harness only through
`@clawspine/dsh-runtime/compat`; `@clawspine/platform-g1` and
`@clawspine/core` remain Harness-neutral.

## Closed execution path

The plugin owns one `SafetyStateMachine`, `SafetySupervisor`,
`PrincipalAclGuard`, `ToolExecutionService`, arbitrator, event queue, and G1
platform instance. Every Agent-facing physical tool follows:

```text
server Agent/principal mapping
  -> runtime Agent tool scope
  -> SafetyState gate
  -> PrincipalAclGuard
  -> cached asynchronous Safeguard HR liveness gate (no LLM call)
  -> local Safety Intent Kernel (one decision per bounded execution intent)
  -> Core arbitrator
  -> G1 handler
  -> zero/stand drain
  -> canonical result / attachment
```

`emergency_stop` and `idle_robot` use the Core emergency tool classification.
No actuator command waits for an LLM turn. The Safety Supervisor's stop port invokes
the platform's `zero_and_stand` handler directly, outside ordinary ACL and
resource leases, so fail-stop can interrupt and drain motion.

No wire-provided priority is trusted. Principal ID, roles, semantic tool
allowlist, classifications, and `priorityTier` all come from the server
configuration. DSH `callId`, `rootCallId`, deadline and `AbortSignal` map to
Core `commandId`, `runId`, absolute deadline and cancellation. The DSH tool
promise settles only after Core and the platform handler settle; locomotion
cancellation therefore includes its final zero/stand drain.

All tool definitions declare concurrency explicitly. Aggregated read-only
sensor routes opt in; walk, turn, emergency and idle remain exclusive.

## Safety lifecycle

The robot starts in `BOOTING`. After topics become fresh, the first probe runs
one real correlated Safe-model terminal canary. The remaining Core boot/recovery
probes check Agent/runtime heartbeat, topics, resources, and stopped prior work
without appending repeated LLM turns to the durable Session. Missing or stale
Safeguard heartbeat enters `FAIL_STOP`.

`safetyReviewTimeoutMs` separately bounds the startup/recovery model canary and
each asynchronous intent review, including queue wait and capped by any earlier
invocation deadline. It defaults to 1,000 ms for existing deployments; a cloud
deployment can explicitly select 10,000 ms. This does not change
`safetyHrLivenessTimeoutMs` (1,000 ms), the 100 ms local health-check interval,
topic/fall guards, or the one-second actuator watchdog. Once the model canary
has succeeded, periodic ACTIVE health checks are local and make no model call.

During `ACTIVE`, every executable intent starts one asynchronous structured
Safeguard review but never waits for it. `block`, malformed/mismatched/late/
timed-out/unavailable review enters `FAIL_STOP`; `emergency` enters
`ESTOP_LATCHED`, cancelling motion through the independent stop path. `allow`
keeps the HR heartbeat fresh. Only startup/recovery canaries and real execution
intents appear in Safeguard Trajectory; periodic liveness checks do not consume
model tokens or Session context. Assistant text is never parsed as a verdict.

Each bounded `actuate` intent also traverses `SafetyIntentKernelPort` once
before resource acquisition. This is the intent delivered to a Low Reflex or
controller, such as `walk_to({x: 5, y: 0})`; it is not every 50 Hz Twist or
JointState sample generated during that Low Reflex execution. The built-in
`UnimplementedSafetyIntentKernel` is intentionally a no-op placeholder and
makes no safety claim. A future trained implementation must apply uniformly to
all executable intents; the runtime does not guess which tasks are "high-risk".
Kernel exceptions fail closed. The training/qualification work is tracked in
the main repository's `docs/migration/SAFETY_KERNEL_TODO.md`.

An independent deterministic IMU monitor latches ESTOP when absolute roll or
pitch crosses `fallTiltThresholdRad` (45 degrees by default), emits a critical
`robot.fall` event, and commands zero/stand. ESTOP never auto-recovers; an
explicit manual reset returns to BOOTING and still requires five healthy
composite probes.

In `watchdog` mode, the platform uses the out-of-process watchdog's exclusive
actuator lease with a one-second process/IPC liveness timeout. This watchdog is
separate from Safeguard HR heartbeat/reviews and the future Safety Intent Kernel. In default
`shadow` mode it never starts an actuator channel.
Do not load `@clawspine/dsh-adapter` in the same profile: it would register the
same semantic tool names and create a second robot-runtime path.

## Agent lifecycle and events

`agents` explicitly lists the registered Agent plugins this composition opens.
Each entry chooses an explicit lifecycle mode. Production should use
`restore-or-create`: DSH Runtime first asks persistent session storage whether
the stable `robotId + pluginId` session exists, resumes only when it does, and
creates only when persistence confirms it is absent. A failed resume never
falls back to a new identity. `create` and `resume` remain useful for deliberate
one-shot/test policy. The plugin disposes every Agent it opened during Cordis
unload.

Core `RobotEvent`s enter a bounded ingress queue, then each Agent has its own
bounded FIFO and worker. Progress events with the same coalescing key collapse
per queue. A worker sends one ordinary event through `followup` and waits for
that Agent to become idle before dequeuing another; critical events bypass the
ordinary queues through `steer`, and every critical event is also steered to
the configured Safeguard Agent. ROS camera/topic samples stay in latest-state
storage and do not become session events.

Mission, maintenance, navigation, and vision request events take a separate
terminal path through the optional `clawspineDomainTools` service; they are
never sent as uncorrelated `followup` messages. Each target plugin has one
serial queue bounded by `domainRequestQueueCapacity` (32 by default). Pending
events with an explicit coalescing key replace older pending values; overflow
emits a typed failure event. Queue depth, completions, coalesces, and drops are
visible in Robot View telemetry. Provider or platform unload aborts the active
terminal run and clears pending work. Without the service, requests fail closed
while an empty/default Agent configuration can still boot in shadow mode.

Example policy (Agent IDs are derived internally from the robot ID and each
`pluginId`; there is no independently configurable session identity):

```yaml
mode: watchdog
agents:
  - pluginId: hr-safeguard
    mode: restore-or-create
  - pluginId: hr-maintenance
    mode: restore-or-create
  - pluginId: hr-navigation
    mode: restore-or-create
  - pluginId: mission-agent
    mode: restore-or-create
safetyAgentPluginId: hr-safeguard
principals:
  - pluginId: hr-navigation
    principalId: agent:g1-navigation
    kind: agent
    roles: [navigation]
    toolAllowlist: [read_camera, read_depth, read_pose, walk, turn, idle_robot]
    classifications: [read, actuate, emergency]
    priorityTier: high-reflex
```

An empty principal list means every Agent tool call fails closed. An empty
Agent list, or absence of `safetyAgentPluginId`, means the platform can observe
ROS but cannot leave BOOTING.

## Robot View telemetry

The composition provides the structural `clawspineTelemetry` Cordis service
expected by `@clawspine/dsh-ui` without importing that package. Its
`getSnapshot`, `listRobotIds`, and `subscribe` methods expose a bounded,
latest-only view of topic health, Safety state, joints, IMU/battery, pose,
resource locks, Agent status, and current/recent physical invocations. Sensor
updates replace prior values; camera bytes are never copied into telemetry.
The service and all subscriptions disappear with the Cordis plugin.

When the optional `clawspineMedia` Host service from `@clawspine/dsh-ui` is
present, successful RGB/depth reads also publish their already-converted PNG
through that service. Telemetry contains only the resulting short-lived opaque
root-relative URL plus MIME, capture time and dimensions. It never exposes an
Attachment ID, local path or base64 body. Removing/replacing the Host service
revokes its URLs and removes media from the latest snapshot; if the service is
absent, Agent ImageBlocks continue to work and Robot View reports live media as
unavailable.

The composition renews only the latest successfully observed RGB and depth
URLs at half of the Host-provided lease. Renewal preserves the opaque URL and
does not copy the PNG, read ROS again, create another Attachment, or append a
Session event. If the event loop misses expiry, the Host unloads, or the URL is
revoked, telemetry removes the reference instead of resurrecting it; the next
Agent camera/depth read establishes a fresh latest snapshot.

## Image boundary

The framework-neutral platform truthfully returns ROS image bytes as
`application/octet-stream`. Only this DSH boundary decodes supported RGB ROS
encodings (`rgb8`, `bgr8`, `rgba8`, `bgra8`, `mono8`, `8UC1`, `mono16`,
`16UC1`) and saves a real PNG through the Harness attachment facade. Depth
returns its metric stats/mapping plus an inverse-depth visualization PNG; raw
media is retained only when configured. The tool output renderer returns a
real attachment-backed ImageBlock.

Before any camera sensor call, the runtime Agent spec must declare image
capability. A text-only Agent fails immediately and produces no attachment.
No model name, provider, endpoint, or credential is accepted by this package.
