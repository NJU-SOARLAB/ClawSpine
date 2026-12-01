# Archived: DSH migration architecture

Historical design snapshot preserved on 2026-09-14. It describes transitional
and optional HR compositions, including runtimes no longer shipped on `main`.
It is not an installation guide or the current native architecture. Follow
[the canonical design](../migration/ARCHITECTURE.md) for current work. Original
text is retained below; links and runtime availability reflect that snapshot.

## Original: ClawSpine on DeepSeek Harness

DeepSeek Harness is the plugin framework and Agent runtime. It is not the
model policy. Deployments bind semantic roles (`reasoning`, `maintenance`,
`vision`, `fast-safety`, and external-only `embedding`) to any compatible provider and
model through profile configuration.

The tested plugin ABI is Harness `0.1.5-alpha.1` / Cordis `4.0.2` (2026-09-09).
The runtime exports version-neutral compatibility entrypoints; old `rc6*`
subpaths remain import aliases, not a claim of simultaneous rc.6 support.

## Native thin path (2026-09-13)

For new RSI experiments, [THIN_RSI_STAGE1.md](../migration/THIN_RSI_STAGE1.md) supersedes the
mandatory Mission/HR composition described below. `launch_dsh_rsi.mjs` composes
`@clawspine/dsh-runtime/native`, the native Arena platform and the shared UI into
an ordinary DSH session. It does not instantiate the legacy HR Supervisor.
Human responsibilities are discoverable skills, compiled into ordinary modules
when useful. Human rules are always injected; stop is independently available.

DSH retains its one Agent/tool lifecycle. Direct calls, Code Mode and file modules
use the same real execution context and native trajectory. Python LR code is
registered into the actual body loop, with source-version binding; a registered
JavaScript tool alone is not a controller. Core coordinates resources, cancellation
and measured handoff, not semantic task completion or a prescribed agent roster.
The native scene APIs report physical facts, not benchmark goals.

This is trusted single-instance module evolution, not full Core process hot swap,
adversarial sandboxing, concurrent RSI or VLA training. Legacy HR packages are
retained for previous deployments and evidence; sections below describe that
compatibility architecture unless explicitly stated otherwise. The
[first actual task report](../demos/thin-rsi-stage1-report.md) separates verified
module execution from the failed transfer and post-trial infrastructure repairs.

Native root entry is now platform-driven: `robots/list` and `robots/watch`
include optional `nativeSessions` from the native robot service's configured
default Session binding. Real telemetry determines connectivity; the legacy HR
directory is not a robot liveness signal. The browser bootstraps an existing
native Session once and preserves subsequent human selection/layout decisions.
For network exposure, ordinary DSH WebServer/Connection configuration owns listen
and Host trust; robot image/model routes explicitly reuse the native Connection
cookie/Host/Origin guard. There is no additional login or robot chat layer. See
[the startup contract and actual validation](../demos/native-dsh-startup.md).

## Ownership

```mermaid
flowchart LR
  Profile[DSH Profile / Bundle] --> Agents[Mission and HR plugins]
  Agents --> Loop[Harness Agent Loop]
  Loop --> Session[Harness Session / Context / Compaction]
  Loop --> DshTools[Agent-scoped DSH tools]
  DshTools --> DomainTools[In-process domain tools]
  DomainTools --> Store[Mission domain store]
  DshTools --> G1Composition[In-process G1 DSH composition]
  DomainTools --> G1Composition
  G1Composition --> Execute[ToolExecutionService]
  Execute --> Safety[Safety state, HR liveness and intent kernel]
  Safety --> Arb[Resource arbitrator]
  Arb --> Platform[G1 platform plugin]
  Platform --> ROS[ROS 2 / hardware]
  DshTools -. Stage 3 only .-> RemoteAdapter[DSH Protocol v2 adapter]
  RemoteAdapter --> Protocol[Protocol v2]
  Protocol --> Python[Transitional Python robot runtime]
  OpenClaw[Optional OpenClaw adapter] --> Protocol
```

- Harness owns Agent lifecycle, turns, model calls, retry, cancellation,
  history, Session events, Context, compaction, and the tool-call loop.
- `@clawspine/core` owns robot-domain truth: Blackboard, events, priorities,
  deterministic safety, resource leases, command idempotency, and execution.
- Mission state is persisted in the ClawSpine domain store. A Harness Session
  records conversation and audit references; it is not the sole record of the
  physical world.
- Platform plugins own ROS integration. Agent and channel plugins never publish
  directly to ROS.
- OpenClaw is an optional channel/compatibility adapter. It owns no Session,
  safety policy, Agent loop, or actuator authority.

## Package boundaries

| Package | Responsibility | Forbidden dependencies |
| --- | --- | --- |
| `@clawspine/core` | Framework-neutral domain contracts and execution | Harness, OpenClaw, concrete HR packages |
| `@clawspine/dsh-runtime` | The sole Harness ABI boundary and typed Agent supervisor | OpenClaw, robot-specific ROS code |
| `@clawspine/dsh-domain-tools` | In-process Mission state, diagnostics, schedules and scoped Mission-to-HR requests | WebSocket adapters and physical handlers |
| `@clawspine/dsh-adapter` | Transitional Protocol v2 robot-runtime bridge | In-process G1 authority |
| `@clawspine/dsh-ui` | Robot View telemetry, replay nodes and bounded live-media host | Platform execution and model policy |
| `@clawspine/dsh-bundle` | Profile composition only | Product logic |
| `@clawspine/mission-store-json` | Explicit-path atomic Mission authority | Harness Session as domain truth |
| `@clawspine/adapter-protocol` | Versioned wire schema and codecs | Agent hosts and robot implementations |
| `@clawspine/adapter-client` | Instance-scoped Protocol v2 client | Harness and OpenClaw |
| `@clawspine/adapter-openclaw` | Optional OpenClaw translation | Core policy and Harness internals |
| `@clawspine/platform-g1` | G1 ROS bridge, tools, reflexes, watchdog | Agent hosts and business HR plugins |
| `@clawspine/platform-g1-dsh` | In-process Core/G1/Agent composition and telemetry | OpenClaw and remote authority |
| `@clawspine/platform-g1-dsh-bundle` | G1 overlay; enables in-process domain/platform rows and disables remote adapter | Product logic |
| `@clawspine/hr-*` | One Agent composition and terminal contract per plugin | ROS publishers and concrete platforms |

The remote adapter and the in-process G1 overlay are alternative composition
paths. A profile must not enable both as actuator authorities.

`scripts/check_architecture.sh` enforces the most important import boundaries.
`scripts/check_dsh_compatibility.mjs` checks the entire resolved Harness package
cohort as well as plugin manifests, preventing old automatic peer contracts
from surviving a partial version upgrade.

## Native browser composition

The Host projects robot/Agent identities, interaction policies, and telemetry.
The browser opens those attached Sessions through the public Session Controller.
It activates a genuine live Dashboard target for robot Sessions, so the upstream
composer works even before a first turn, with no filesystem workspace or fake
history. Empty Chat activation alone does not count as visible content.
DSH owns Chat, Trajectory, editor state, Queue, Steer, Stop, and model selection.
The model-role composition uses native `installModelSelection` so prompt
variables and request routing agree; output caps stay deployment-controlled.

The robot tree occupies an additive sidebar seat outside the code workspaces.
Dashboard remains a conversation view and also registers an additive
`sidebar.right.pane.tab` page with native `sidebarRightTabs`. It coexists with
files, Tool details and other plugin tabs instead of replacing the rightbar.
The native dock owns resize, tab visibility, floating and fullscreen behavior.
An operator's explicit close is not reversed by ordinary
session-list or telemetry updates. High-frequency telemetry and model assets
remain on their bounded Host channels rather than becoming Session history.

The shared Agent directory has one browser subscription, reused by the tree,
selector, first-message activation, and split controller. There is no additional
chat transport, transcript store, Agent loop, or custom model picker.

Two exact-version upstream patches address alpha integration gaps: history
admits already-attached Agents without a `cwd` while retaining cold/subagent
checks, and Connection RPC registration uses the public caller tracker plus
an injected optional HTTP carrier. The old blank-session layout patch is
retired because alpha's docking API handles that case natively.
These patches are tracked in `patches/`, installed by pnpm, propagated
through the official profile plugin manager, and tested with real controllers
and a browser. They are not private DOM or mutable Session workarounds; remove
them when an upstream version provides those behaviors directly.

Alpha persists V3 Sessions and reconstructible timed assistant streams. Native
Chat owns transient-to-durable message settlement; ClawSpine terminal cards
observe durable tool results only. Persistence belongs to the Agent Loop's
write handle. Restore-or-create queries native storage metadata before choosing
create or resume, and never uses JavaScript constructor identity to infer
absence across linked modules in deployed ROS profiles.

## Physical execution invariant

Every physical command follows one path:

```text
authenticated principal
  -> server-assigned priority tier and ACL
  -> current SafetyState gate
  -> deterministic topic/fall/authority checks
  -> cached Safety HR Agent/runtime heartbeat
  -> local Safety Intent Kernel interface (currently unimplemented)
  -> resource arbitration
  -> platform executor
  -> physical stop/readback
  -> canonical result and RobotEvent
```

An `Invocation.commandId` is idempotent. Repeating an identical command returns
the existing result; reusing the identifier for different input fails with
`COMMAND_ID_CONFLICT`.

Cancellation is cooperative but resource-safe: the AbortSignal reaches the
platform handler, and its actuator lease remains held until that handler has
actually settled. A preempting command cannot begin while the old action is
still draining. Emergency stop is a separate hardware path and does not wait
for an ordinary resource lease.

The LLM Safeguard is not synchronously invoked for each command. Startup and
recovery require one real structured model canary; the remaining liveness
checks are lightweight Agent/runtime heartbeats that do not write Session
turns. Every admitted execution intent launches one asynchronous structured
review. A later block/error may move the system to `FAIL_STOP` or
`ESTOP_LATCHED` and cancel motion, but the intent does not wait for the LLM.
Missing or stale heartbeat prevents new actuation. The future local Safety Intent Kernel is a separate
small bounded-latency model applied once to each executable intent sent to an
HR/Low Reflex or directly to the controller. It does not inspect every control
loop sample produced while that intent executes, and the runtime never guesses
task-level risk. Its current placeholder is explicitly unimplemented and
tracked in `SAFETY_KERNEL_TODO.md`.

## Scene-independent embodied skills

With `unifiedSkills: true`, the existing Mission, Navigation and Manipulation
Agents operate through the same skill contract in any supplied scene. A scene
provides objects, geometry, live state and sensor observations; it does not
define a new set of executable HRs, target-specific tools or a task judge.
The opt-in path preserves the previous Galileo regression implementation.

```text
Outer experiment designer / orchestrator
  ├─ private task criteria, difficulty review, frozen scene and trial evidence
  ├─ ordinary user goal → native DSH Mission Operator → Mission Agent
  │                                              ├─ Navigation HR
  │                                              └─ Manipulation HR
  │                                                  ↓
  │                        same read_scene / navigate / manipulate contract
  │                                                  ↓
  │                       Core authority + measured stop / resource release
  │                                                  ↓
  │                     simulator adapter → unchanged G1 / Homie / GR00T
  └─ read-only audit ← actual simulator state + native DSH / Core records
```

`@clawspine/platform-g1-arena-dsh/unified` supplies the common service. The
Isaac backend uses `NoTask`, a local scene USD and the same 43-DoF G1 with native
50-D policy mapping. A different simulator may need a transport and robot
adapter, but a different room must not require another robot skill interface.
An OmniGibson adapter is not yet implemented or validated.

The actor interface exposes the documented simulation-semantic object catalog,
live fixture state and camera/depth/robot observations. This is not a camera-only
benchmark. The separate admin credential grants read-only audit snapshots and is
not given to DSH. The runtime snapshot contains only four scene-neutral modules,
not old task probes, goal predicates or reference plans. Mission completion is a
model claim; only the outer evaluator grades the requested world-state outcome.

The shared interface does **not** establish policy generalization. The present
unchanged GR00T checkpoint was trained for a narrower box task; attempts on
unseen kitchen fixtures may fail. Real robot control, measured stopping, Core
release, semantic task success and full-chain success are separate evidence.
CPU PhysX and GPU RTX are recorded separately. Physics pauses while idle and
awaiting policy inference; wall-time budgets still apply.

## Typed Agent completion

Navigation delegation uses a virtual `navigation_goal` dispatch capability,
not the sensor operation `read_pose`. The Navigation Agent's dispatch allowlist
accepts only that entry; its model-visible camera/depth/pose/motion tools and
Web read-only advisory tools remain separate. Mission sends the complete bounded
objective and failure policy, and Navigation owns the baseline and per-motion
perception. A typed request cannot silently become an advisory chat; unsupported
or read-only objectives must produce an honest blocked terminal with observed pose.

Assistant prose is never parsed for control decisions. Agent plugins finish a
run through one strong terminal tool correlated to the active `runId` or
`auditId`. The runtime rejects malformed, duplicated, mismatched, late, and
post-timeout submissions. A successful terminal tool calls
`exec.concludeTurn()`.

The standard contracts are:

- `safety_verdict`
- `hr_result`
- `navigation_complete`
- `mission_commit`
- `vision_observation`

## Events and media

- Critical events are never dropped.
- Ordinary events use a bounded FIFO.
- Progress events with the same coalescing key replace older progress.
- High-rate ROS values live in a latest-state/telemetry cache, not in Session
  history.
- Images enter an Agent turn only as content-addressed Harness attachments.
  Video and continuous depth streams do not enter the Session log.
- Model modality is checked before an image message is committed. A text-only
  route fails loudly instead of discarding the image.

## Fail-stop

The domain state machine is:

```text
BOOTING -> ACTIVE -> FAIL_STOP -> RECOVERING -> ACTIVE
                         \-> ESTOP_LATCHED --manual reset--> BOOTING
```

In the final TypeScript G1 composition, `FAIL_STOP` immediately closes the
actuator policy gate, requests cancellation of active work, and invokes the
independent zero-velocity/stand path. Recovery requires five consecutive
one-second, side-effect-free probes plus fresh critical ROS topics, no resource
locks, and no old active Invocation. The robot then remains idle for two
seconds before returning to `ACTIVE`.

Explicit emergency stop, fall, or hardware fault enters `ESTOP_LATCHED` and is
never auto-cleared. The TS G1 control side maintains a separate 1 s watchdog
lease so process crashes and a blocked Node event loop also result in a stop.
The transitional Python bridge has neither the equivalent independent stand
command nor process-external watchdog/global publisher lease, so it is a
migration comparison path and not an accepted final safety target.

## Preview dependency policy

Harness is pinned to `0.1.5-alpha.1`, Cordis to `4.0.2`, Node to the 24.x line
(`>=24 <25`, repository default `24.15.0`), and pnpm to `11.7.0`. Only
`packages/dsh-runtime/src/compat/` imports or declaration-merges the
Harness ABI. Its Host, Agent-loop and UI facades are upgraded together with
the resolved-dependency check, real Session/Agent tests, authenticated Web boot,
and browser interaction tests. GPU/ROS acceptance is reported separately for
each tested deployment; an offline UI smoke does not repeat that acceptance.

The legacy Python Agent loop is disabled by default. `--legacy-agent-core` is a
no-platform diagnostic flag: the CLI and runner factory reject it once a robot
bridge is loaded. It is not part of the new architecture or a hardware rollback
mechanism. A hardware rollback is a whole-runtime restart to a separately
safety-qualified deployment after authority drain and lease release.

## Native simulation recovery and posture (2026-09-13)

The native service explicitly declares simulation, real or unknown environment.
Ordinary task failures are feedback for the model's own recovery strategy, not
Core object-specific ESTOP predicates. `idle_robot` drains without a latch;
simulation `recover_robot` releases agent-origin stops through measured drain and
health revalidation. Human-origin Stop requires an explicit human resume/reset
request, either through the native controls or relayed in the native conversation.
Arbitrary in-process modules remain outside a hardened security sandbox.

An optional loopback launcher capability provides `restart_simulation`, retaining
the DSH Session, workspace and old evidence while replacing only the owned body.
The scene reset is a new attempt. Missing drain telemetry does not prove a stopped
robot: explicit simulation teardown can instead establish that the old body
process was terminated, ending its execution as interrupted without a fake drain
or ACK. This exception is not a physical-hardware release path. New observations
and cameras are rebound to the new producer; no old command is replayed.

Whole-body Low Reflexes expose the current controller's native bodyPosture
(pelvis-height and torso RPY) alongside upper joints and base velocity. The current
Galileo controller is Homie V2, not SONIC. Measured posture and applied reference
are distinct observations; a wired crouch input is not certified reachability or
proven floor-grasp success. Policy limits and posture smoothing stay local to the
controller. See `docs/demos/native-recovery-posture.md` for API and test boundaries.

## Human-owned native plugin preferences (2026-09-14)

ClawSpine registers one settings namespace and one card in DSH's existing Plugin
Settings surface. A small persistent preference file is shared read-only with
the simulator and survives isolated run directories. It selects observations,
simulation restart permission, synchronous/asynchronous physics, rendering and
sensor archival. These are human experiment choices, not another HR supervisor
or a semantic task-risk classifier. A user-requested simulation reset needs no
automatic proof of task impossibility; autonomous resets still report a reason.

Privileged scene truth is off by default. Published tools, their programmatic
composition and the Low Reflex observation callback expose selected robot
measurements. Internal control/stop telemetry is retained independently, so
turning off a model observation does not disable the controller or fabricate a
connection fault. The model is not given a settings-mutation tool. Arbitrary
same-process code remains trusted, not an adversarial sandbox; old conversation
knowledge is not erased when a setting changes.

Live images/clouds are bounded transient media; native tool-call images are
durable trajectory attachments. Sparse sensor snapshots are on and dense sensor
archives are off by default. Depth/cloud visualization derives from actual
metric depth, intrinsics and camera pose. Privileged object ground truth is not
a substitute for sensor projection. See `docs/demos/native-plugin-settings.md`.

### Render-calibrated clouds and native provider reuse

Point-cloud calibration comes from the depth image's actual render product,
including projection, optical convention, world transform and stage units.
IsaacLab CameraData is not assumed to match RTX's projection or current Fabric
pose. A PhysX body-link plus configured camera mount is an independent diagnostic,
not a source of scene objects. The UI overlays coordinates only when their frames
agree; a camera-optical preview does not imply a known world transform.

New native instances seed only standard DSH provider settings from the invoking
DSH_HOME (default `~/.dsh`) and use DSH's existing shared credential service.
Provider environment variables are passed to DSH only. Session history, Web
authentication, robot permissions and body tokens remain instance-local; provider
reuse does not choose a new default model or import arbitrary executable plugins.
This is launch composition, not an additional credential service in ClawSpine.
See `docs/demos/native-pointcloud-providers.md` and
`docs/demos/native-provider-inheritance.md` for measured results and exact scope.

Subscription model discovery must retain its last successful account catalog
when a transient refresh fails, just as capability resolution does. The pinned
0.9.0 subscription plugin has a narrow, recorded install-time compatibility
patch for this behavior; auth invalidation/cancellation and future successful
catalog replacement remain upstream-owned. No model IDs are inserted into the
native picker. See `docs/demos/native-gpt6-catalog.md`.
