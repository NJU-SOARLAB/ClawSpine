# Migration implementation status

> Historical snapshot. The Python core, old channel adapters and standalone
> dashboard mentioned below were removed from `main` on 2026-09-14. Original
> acceptance results and limitations are preserved, not restated as current
> requirements. Use [the current architecture](ARCHITECTURE.md) and
> [documentation index](../README.md) for today's product path.

Status date: 2026-09-09

This file distinguishes repository implementation from deployment acceptance.
Passing portable tests does not authorize a robot actuator cutover.

## Implemented in the repository

- A Node 24-only (`>=24 <25`, default `24.15.0`) / pnpm 11.7 TypeScript
  workspace with Harness `0.1.5-alpha.1` / Cordis `4.0.2`
  pinned exactly and all preview imports isolated behind the runtime's
  version-neutral `compat*` exports (the historical `compat/rc6*` names are
  retained as import aliases). The full resolved package graph is checked for
  mixed upstream ABI versions, including automatically installed peers.
- Native robot Sessions use the original DSH composer from the first message,
  a scoped live Dashboard target, robot entity navigation, a managed model-role
  badge, and a resizable split that yields to ordinary coding Sessions. Two
  tracked exact-version upstream patches support no-workspace history and
  optional-carrier RPC registration; bootstrap propagates them into isolated
  profiles. Alpha's native docking sidebar replaces the old Details takeover
  and makes the former layout patch unnecessary.
  Browser bundles are staged and atomically published, preventing temporary ESM
  compiler output from breaking the live classic-script module loader.
- Framework-neutral Core contracts, revisioned Blackboard, bounded event queues,
  named priority tiers, asynchronous resource-drain arbitration, idempotent
  execution, cancellation and the fail-stop/recovery state machine.
- Native DSH Agent lifecycle, stable per-robot/per-plugin Sessions, semantic
  provider/model roles, modality validation, strict terminal-result channels,
  and independently installable Mission, Safeguard, Maintenance, Navigation,
  and Vision Observer plugins.
- A real offline Harness integration mounts Agent Loop, JSONL persistence, LLM and
  tool services: it verifies stable create/restart/resume with preset binding,
  then drives an ordinary tool, an invalid terminal call, model correction, and
  a correlated terminal commit without network access. Unit contracts cover
  deadline cancellation and image preflight separately.
- An explicit-path Mission state provider uses checksummed atomic snapshots,
  optimistic revisions, restart replay, and bounded terminal-journal
  compaction. Its default row registers no service and performs no write;
  enabling Mission without durable authority fails closed.
- Protocol v2 schema/client and a transitional Python server implementation
  with authenticated negotiation, command/run correlation, progress, result,
  cancellation, reconnect-safe command replay, media references, absolute
  deadlines, a structured Safety verdict and a reserved independent stop path.
- An optional, instance-scoped OpenClaw adapter. It is disabled by default and
  has no Core, Session, safety-policy, or Agent-loop ownership.
- A provider-neutral DSH bundle. Its general provider adapter has zero routes;
  the remote Protocol adapter is disabled until a Stage 3 profile explicitly
  enables it, preventing tool collisions with an in-process platform.
- A separate in-process domain-tools plugin owns Mission reads/CAS updates,
  maintenance diagnostics/schedules, and allowlist-rechecked Mission-to-HR
  Supervisor proxies without WebSocket or physical authority. The G1 overlay
  enables it and disables the remote adapter; per-target terminal request
  queues are bounded and serial, report overflow/coalesce counters in telemetry,
  cancel on unload, and serve exact durable Mission replays without a second
  Agent turn.
- The Harness Robot View has a bounded, Session-free telemetry channel and a
  provider-neutral Host media registry. Trusted camera/depth providers publish
  bytes or lazy readers and receive only short-lived opaque root-relative
  URLs; expiry/capacity/provider unload revoke them, responses are `no-store`,
  and non-loopback exposure fails closed without explicit external auth and TLS
  termination attestations. Durable Session images remain on Conversation's
  separate session-authorized resolver.
- An idempotent local DSH profile bootstrap. It composes base, the official Web
  app surface, and the ClawSpine bundle, preserves the user patch, pins DSH's
  child pnpm to 11.7.0,
  and is exercised against a disposable `DSH_HOME` with real config dumping.
- A TypeScript G1 platform package in `ClawSpinePlayground`, including a lazy
  `rclnodejs` port, sensor tools, 50 Hz walk/turn Low Reflexes, shadow mode,
  a process/IPC single-authority lease, and a separate 1 s watchdog process.
  These are repository capabilities of the final TS target, not evidence that
  a deployed ROS graph or robot has passed authority cutover. Its DSH
  composition keeps RGB/depth PNGs as Session Attachments for Agents and, when
  Robot View is installed, also publishes the same converted bytes through the
  optional media registry; telemetry contains only URL/MIME/capture/dimensions
  and clears them when the Host unloads.
- A live 3D Robot View driven only by published telemetry: the platform
  declares a URDF document directory, the UI Host serves it read-only under
  `/clawspine/model/<provider>/<path>` with an extension allowlist and
  realpath containment, and the browser performs forward kinematics from the
  reported joint positions plus the full odometry quaternion. No joint name or
  link length exists in the UI package, and a missing model document leaves the
  panel explicitly without link geometry rather than drawing a stand-in robot.
- Bounded depth point clouds and flat semantic anchors in the same Robot View.
  Geometry is projected once in the ROS-owning platform package and crosses the
  boundary only as a short-lived opaque media URL with a fixed
  `pointCount * 12` XYZ float32 (+ optional RGB uint8) layout; anchors are a
  capped flat list. Depth intrinsics are rescaled only after an explicit
  same-aspect check, because RGB `CameraInfo` applied to depth pixels mirrors a
  cloud while still looking plausible.
- A selectable G1 low-level controller: `cmd_vel` (ROS velocity controller) or
  `sonic` (NVIDIA GEAR SONIC whole-body controller, commanded as a msgpack
  `ControlGoalMsg` on `ControlPolicy/upper_body_pose`). Both share the one
  process actuator authority, so a profile cannot enable both; the
  out-of-process watchdog is still the only publisher and re-validates the
  structured goal before encoding it. SONIC owns joint-level control, so a
  joint command on that path fails loudly instead of being dropped.
- An Isaac Sim bridge that places Isaac behind SONIC's own `unitree_hg` DDS
  contract, so the unmodified SONIC policy, planner and PD loop drive the
  simulated G1. The mapping (motor order, PD law, staleness fail-safe) is unit
  tested; the end-to-end Isaac session is a deployment gate below.
- Secret checks and removal of live credential text from both working trees.
  Historical credential locations are documented without reproducing values.

## Observed alpha Isaac acceptance, 2026-09-09

The full headless Isaac Sim 5.1 / office / golden `model_3100.pt` run completed
on this host with DSH `0.1.5-alpha.1`:
`/tmp/clawspine-isaac-alpha-real-20260909-02/result.json`.
It includes the browser acceptance and independent ROS survey receipts.

- Requested body-relative `(0.5 m, 0 m, 30 degrees)`; measured
  `(0.647725 m, -0.028432 m, 32.921 degrees)`, endpoint error `0.150436 m`.
- Eight real sensor streams observed, including both CameraInfo topics;
  native Replicator RGB `1280x736/rgb8` and depth `224x128/32FC1`.
- The real browser submitted a new durable Mission to completion, cancelled a
  separately correlated Mission with native Stop, displayed original
  Chat/Trajectory and loaded the URDF model with `29/29` driven joints.
  Browser page and console errors were zero after fixing the actual
  four-argument URDF mesh-loader callback.
- Unique watchdog authority remained enforced; DDS observed zero Twist and
  the exact 29-joint standing command, all owned processes exited, and an
  independent fresh probe found zero actuator publishers after cleanup.

The decision adapter in this run was the deterministic validation model, while
physics, GPU locomotion policy, ROS transport, Web, tools and rendering were
real. Cloud LLM decision quality was not tested in this alpha run because no
configured credential was available. This observation does not certify real
hardware or the unimplemented Safety Intent Kernel.

## Transitional, deliberately retained

- Python remains available as the robot/ROS side of Protocol v2 while the G1
  TypeScript platform is validated. It does not start an LLM or Agent loop by
  default.
- `hr_runner.py`, `llm_provider.py`, `tool_schema.py`, their tests, and the v1
  protocol parser remain temporarily for diagnostics and compatibility. The
  `--legacy-agent-core` flag is diagnostic-only and both the CLI and runner
  factory reject a loaded platform bridge. Protocol v1 and loopback/shared-token
  v2 connections are observer-only. Hardware rollback requires a separately
  deployed, safety-qualified runtime; these retained files are not one.
- The old standalone dashboard remains in the tree but is no longer launched by
  default. The supported target is the Harness Robot View.

## Deployment gates still requiring external systems

The following cannot be truthfully completed in a portable repository run:

1. Revoke and rotate every historically exposed provider credential. The
   credential owner must perform this outside Git; a history rewrite requires
   separate coordination with all repository users.
2. Configure a real Harness profile with explicit `reasoning`, `maintenance`,
   `vision`, and `fast-safety` routes and environment/credential-service references.
3. Run the DSH profile against the transitional Python runtime with the chosen
   model providers, including a real image-capable route.
4. Source ROS 2, install the optional native `rclnodejs@2.1.1` peer, verify a
   real RGB/depth read end-to-end in both the Agent ImageBlock and a browser
   Robot View URL, and run the G1 package first in shadow mode against
   simulation and then against a supervised robot.
5. Demonstrate the one-second asynchronous Safety HR liveness failure path,
   one-control-cycle independent stop, 1 s process-crash watchdog, five-probe
   recovery, and manual ESTOP reset on the target TS control stack. Train and
   qualify the local Safety Intent Kernel described in `SAFETY_KERNEL_TODO.md`; until
   then it remains a non-claiming placeholder. Verify from the live ROS graph that the TS
   watchdog-controlled publisher is the only actuator authority, the legacy
   Python bridge is stopped, and iPlanner remains path-only.
6. Compare Python and TypeScript Blackboard snapshots, events, canonical tool
   output, control calculations, arbitration, cancellation and resource drain.
7. Acquire an exclusive actuator-authority lease, perform a whole-runtime
   restart rollback drill using a separate safety-qualified deployment, and
   obtain the safety acceptance needed for authority cutover.

Only after these gates pass may a release remove the retained Python Agent
files and declare the Python runtime no longer a product dependency. Until
then, the default ownership has migrated to DSH, but hardware cutover remains
intentionally gated.
