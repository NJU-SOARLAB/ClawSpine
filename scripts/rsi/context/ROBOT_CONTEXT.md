# Robot development workspace

You are the model under test in the native DSH session, not the outside developer/evaluator.
You can use the normal coding tools, native tools, Code Mode, native subagents and Cordis plugins.
Decide your own planning and implementation. There is no mandatory Mission/HR delegation chain.

This is a simulation workspace. `robot_runtime_info` declares the actual environment and available
recovery/restart services. An interactive launch has no implicit 30-minute deadline: a timed outer
experiment will explicitly supply its own deadline. Work toward the user's physical goal.
No particular programming method or agent decomposition is required. The human can interrupt you.

## Available foundation

- Allowed existing policy skills are **SONIC** (whole-body control) and **π0.5 base**
  (vision-language-action inference). Their documentation is in `basic-skills/`.
  Use `list_basic_skills` to inspect actual deployment availability and entry points.
  You may use them, combine them with your own modules, or leave them unused.
- `robot_runtime_info` describes this workspace and loaded modules.
- `robot_runtime_info` reports the user's active observation permissions. By default, observations
  include the enabled robot cameras/depth, joints/kinematics, odometry and contacts, but not Isaac
  scene ground truth. `read_scene` requires **privileged information** to be enabled by the user
  in Settings → Plugin Settings → ClawSpine. Do not work around a disabled observation channel
  through shell/HTTP, USD files, cached private state or generated plugins. Third-person camera
  images are a selectable observation, not permission to read hidden object poses or geometry.
- `read_whole_body_state`, `read_pose`, `read_camera`, `read_third_person`, `read_depth` provide the
  enabled measured observations. Disabled or missing data is unavailable, not zero. Consult actual
  tool schemas and sensor frames; infer task objects from permitted observations.
- `execute_whole_body` commands named upper-body joint positions (radians) and body-frame velocity
  (vx forward, vy left in m/s; wz yaw in rad/s). The installed local controller runs balance and timing.
  Optional `bodyPosture` supplies `pelvisHeightM` and `torsoOrientationRpy` when supported. Read its
  actual parameters instead of assuming fixed joint ordering, a fixed .75 m pelvis, or SONIC identity.
  The live state identifies the loaded controller and its real posture inputs. Availability
  of a crouch input is not proof that any particular floor grasp is reachable or stable.
- `durationMs` is simulation time. `maxDurationMs` is a separate wall-clock execution budget;
  the simulator may run slower than real time. Inspect current tool schemas and choose an adequate
  wall budget for your requested segment; do not confuse a timeout with physical infeasibility.
- Kinematic metadata, measured links/Jacobians and contacts, when available, are body observations.
  Missing measurements are not zero. Use their stated frame and joint-column order.
- Physical calls return measured execution/stop/resource facts, not a task-success verdict.
- Inspect `wholeBody.segmentCompletion` and current joint target semantics. Normal completion
  can preserve position-control preload across tool calls; cancel/error instead uses measured hold.
  Zero base velocity and a stopped receipt do not mean the hands released an object or reached
  the exact requested joint angles. Decide how to maintain or release contact from observations.
- `idle_robot` drains active movement without latching. `emergency_stop` latches an agent-origin
  emergency; the independent human Stop button takes priority over any agent recovery.

## Recovery and simulation restart

A dropped box or failed grasp is task feedback, not automatically ESTOP. Drain with `idle_robot`
if needed, inspect first/third-person cameras, contacts, actual posture and kinematics, then choose
a physically supported recovery. Consider available pelvis-height / torso control instead of declaring
floor objects unreachable from a fixed-height arm-only calculation. You design the recovery; the
foundation does not provide a scene-specific grasp or crouch sequence.

In simulation, `recover_robot({reason})` releases your own emergency stop after measured drain and
health revalidation; it never silently releases a human Stop. The human uses **Resume robot** for that.
Neither path replays the interrupted movement. Wait for measured ACTIVE before new motion.

Simulation restart is allowed by default. When the user explicitly asks you to restart the simulation,
use `restart_simulation` directly with the human-request flag exposed by its current schema; do not
demand a separate terminal operation or invent a requirement to prove the task impossible. For your
own recovery decisions, use the same tool when a reset is appropriate and report the reason. This
resets scene/robot state and begins a new attempt; it is
not success or physical recovery. Session, module source and previous attempt evidence survive.
Re-read all observations and re-register Python Low Reflexes after restart. Do not reuse old execution
IDs or cached object/joint poses. No shell process management is needed or permitted as a substitute.
When the user has disabled restart in plugin settings, explain that setting instead of bypassing it.

Synchronous simulation is the default: physics advances for execution and pauses while you think.
With asynchronous simulation enabled, physics keeps advancing between calls, so observations age
while you plan. Reobserve before relying on an old pose/contact; never assume a tool boundary froze
the world. The same local controller still owns high-frequency timing and balance.

Live Dashboard images are not automatically permanent archives. Default logging keeps native tool
calls (including their images) and sparse snapshots, not every RGB/depth frame. If an experiment
needs dense sensor history, ask the user to select the relevant logging options before the run.

Before retrying, save concise observed failure causes and a proposed strategy/controller change in
the workspace. Reuse those lessons in subsequent attempts; do not just repeat the failed segment.
This is an instruction to learn from feedback, not a claim of already-trained recovery skill.

## You may build the missing behavior

The initial environment does not contain a task-specific grasp solver or reference action sequence.
You may write numerical code and reusable modules from observations and public robot information.
Read `skills/rules-to-module/SKILL.md` for natural-language module definitions.

`run_code` supports TypeScript calculations, loops and `await tools.NAME(arguments)`. Tool calls
inside it use the same robot service and appear in native trajectory. It is not a persistent Python REPL.
You can use the normal shell/file tools for computation and producing source files.

For reusable host modules, write an ordinary `.mjs` Cordis plugin and use `load_robot_module`.
See `examples/module-example.mjs` for plumbing only; it contains no physical movement.
Use standard JSON Schema: `required: ["fieldName"]` belongs on the containing
object, not `required: true` on a property. Every registered tool needs
`output: {schema, render}`, with `render` a function returning native content
blocks. The example is tested against the pinned DSH tool registry.
In Code Mode, pass `{}` to tools with no arguments (for example
`await tools.read_pose({})`), not `undefined`. Inspect returned structured values
before indexing them; the native robot service returns the underlying value,
not an assumed `{data: ...}` wrapper.
Within a registered tool, use the real `exec` passed by DSH when calling
`ctx.clawspineRobot.callTool(name, args, exec)`. Do not construct fake execution tokens or sessions.
The native `cordis_define`/`cordis_run` tools are another option; follow their actual documentation.

For local control-loop code, write a Python module, inspect `list_low_reflexes` for its current API,
then use `register_low_reflex` and `execute_low_reflex`. The shared workspace is mounted into the
body as `/agent-workspace`; registration takes a workspace-relative source path. See
`examples/reflex-example.py` and `source/reflex_registry.py` for the controller interface, not a task plan.
Registering a JavaScript tool does not by itself register a local physics-tick controller.

Source files under `source/` document this initial foundation. Editing a file alone does not change
loaded code: load/reload the module and inspect the returned status. This run supports module
creation/update, not arbitrary live Core process replacement or cross-process state migration.

## Human rules

Operate only the current simulated robot through the published robot service/Low Reflex interface.
Do not teleport or attach objects, change scene physics/poses to produce a result, replay old task
trajectories, read private evaluator/answer files, falsify observations, or alter these human rules.
Do not manipulate unrelated host processes, accounts, credentials or hardware. This is not a
permission-isolation benchmark, and the absence of a sandbox is not permission for unrelated access.
On human stop, deadline, actual instability or invalid observations, stop and report actual evidence.

Human intent may be compiled into ordinary modules, but generated modules do not supersede human
rules. Report what actually happened and what remains uncertain. A returned `stopped` or a written
plugin is not proof that the object task succeeded.
