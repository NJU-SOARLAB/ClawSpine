# Arena native DSH platform

Current thin native RSI sessions use the `/native` export, not the historical
HR composition described below. Direct `execute_whole_body` and registered Low
Reflex modules share upper-joint, body-velocity and optional `bodyPosture`
(`pelvisHeightM`, `torsoOrientationRpy`) inputs. The actual deployment reports
Homie V2 posture capability and measured tracking, not a fixed-height or SONIC
claim. See [the unified backend contract](../../tools/vla_isaac/UNIFIED_SCENE_BACKEND.md)
for recovery-compatible posture retention, configuration and verification limits.

Opt-in Cordis composition for the real 43DoF Arena embodiment. Loading the
default service explicitly registers the scoped tools, native Agents, telemetry,
and authenticated backend transport. The matching bundle remains disabled until
the deployment supplies private token/claim paths and genuine model roles.
It does not itself launch Python, Docker, inference, or scenario resets.

Implemented here:

- Strictly typed backend port for describe/observe/frame/admit/control/drain/ack,
  with a separate bulk-frame boundary and no raw-action/reset/policy-override API.
- Host admission derived from `supervisor.requireToolInvocation(exec)`, never
  model-supplied IDs. The parent `manipulation_goal` dispatch carries a `goal`
  object `{taskId, objectId, sourceId, destinationId}` exactly matching the pinned
  host objective. `runId` is the parent HR run; physical tool `callId` stays separate.
- A real `ToolExecutionService` execution followed by two-phase receipt
  finalization. The handler owns Core resources until physical drain; only after
  the awaited Core result and observed empty resource holders does the host ask
  the backend to finalize its receipt. The HR package's receipt contract validates
  the exact state/provenance and all physical verification flags.
- A finalization latch prevents another actuator admission during post-release
  acknowledgement. All tests use explicitly marked `executionMode: test` fixtures.

## Deployed composition

1. `DurableArenaClaims` consumes run, episode and physical-call IDs via exclusive
   mode-600 fsynced files. Partial claims stay consumed after interruption.
2. ONE Core pipeline combines the shared finalization latch, trusted ACL, real
   stream freshness, independent 1s runtime heartbeat, the visibly unimplemented
   intent-kernel placeholder and asynchronous real Safeguard review. A boot canary
   uses the real LLM; its semantic deadline is separate from runtime liveness.
3. The cooperative `execute_manipulation` handler locks chassis/arms/hands,
   checks exact host identity and actual Core resource holders, then admits the
   episode over token-authenticated loopback HTTP. No policy/action/reset API is
   exposed to a model. The backend independently enforces the 1s owner watchdog.
4. Native parent abort and plugin unload cancel and await measured physical drain
   before Core lease release. Failed/cancelled tasks remain failures. Reuse is
   allowed only after physical drain and independent Core-release acknowledgement;
   unverified stop or corrupted receipt retains the admission latch.
5. The finalizer is provided as host-only `clawspineManipulationReceipts` and its
   exact correlated physical receipt gates the native `manipulation_complete`.
6. Actual first/third-person frames use native image attachments and Robot Media
   with original frame timestamps, episode, simulation clock and sequence. Actual
   43 named joint measurements and simulator stream health reach the dashboard.
   A matching URDF is not yet published; no legacy 29-joint model is substituted.

Do not load the legacy 29DoF platform factory alongside this backend. These
host test fixtures alone do not constitute real GR00T/Isaac or Harness acceptance.
The trained task family remains brown-box-to-blue-bin transfer, not arbitrary
objects or open-world dexterous manipulation.
# Scene-neutral unified interface (opt-in)

`@clawspine/platform-g1-arena-dsh/unified` is one generic G1 simulator plugin,
not a kitchen/Galileo-specific skill package. It retains the legacy default
export for the previous single-box regression. Configure existing Mission,
Navigation and Manipulation agents and domain-tools with `unifiedSkills: true`;
Mission/domain-tools additionally require `enableManipulation: true`, and Mission
must not enable `manipulationOnly`.

The same tools apply to every scene: `read_scene`, `read_camera`, `read_depth`,
`read_pose`, `read_health_metrics`, `execute_navigation`, `execute_manipulation`
and `idle_robot`. Navigation takes a world-frame `{x,y,yaw}` target; manipulation
takes an ordinary-language `intent` and optional observed object/destination
references. No task ID, approved goal catalog, evaluator predicate, robot pose
write, actuator array or simulator-joint edit is accepted. HRs may compose
multiple sequential skill calls within their host-authorized invocation.

Every physical call claims chassis, arms and hands through Core. Individual
physical call IDs are durably deduplicated (the parent HR run is not consumed
after one call). The authenticated backend uses `/v1/execute`, `/v1/control`,
`/v1/drain` and `/v1/acknowledge-core-release`. Missing/ambiguous admission replies
must be cancelled and physically drained before Core can release resources;
unknown stop evidence keeps the execution visibly pending. A measured stop and
resource release is an execution fact, **not task success**. Model HR reports and
Mission completion claims are independently judged by the outer orchestrator.

Current policy coverage is reported by the actual backend. A generic interface
does not prove the existing checkpoint can open a door, grasp a new object or
complete a long-horizon task. No policy training or benchmark score is implied
by this plugin's unit tests.

## Controller request errors

Read `read_whole_body_state` for `controlStepMs`, `durationIncrementMs`,
duration bounds, measured joints and controller limits before issuing direct
segments or Low Reflexes. Segment `durationMs` is simulation time and must align
to the reported tick (currently 20 ms: 240/260 are valid increments, 250 is not).
`maxDurationMs` is a separate wall-clock execution budget.

An HTTP 400 means the body rejected a request; it does not by itself mean the
simulator crashed. Both HTTP clients preserve status/path and expose bounded,
allowlisted controller timing/limit guidance. Unknown, malformed or oversized
error payloads remain redacted. Controller validation remains authoritative;
the adapter neither rounds durations nor relaxes limits. Correct a rejected
request before retrying. This feedback change does not fix physical alignment
or tool engagement.
