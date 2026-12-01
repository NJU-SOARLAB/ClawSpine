# Operating a scene for task design

This is a privileged **authoring** workflow. It is not an HR, robot skill, or
alternate policy server. Run it in an isolated simulator instance, with a fresh
output directory and no active DSH admission, model service, production backend,
or real robot connection.

## ClawSpine Galileo adapter

The project adapter lives in the sibling Playground checkout:

```bash
node /absolute/ClawSpine/playground/tools/vla_isaac/author_scene.mjs --help
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node /absolute/ClawSpine/playground/tools/vla_isaac/author_scene.mjs --request /absolute/authoring-request.json
```

Read the actual CLI help and request validator before using optional operations.
In Playground the validator is
`tools/vla_isaac/docker/scene_authoring_contract.py`; checked request examples
live in `tools/vla_isaac/authoring_examples/`. Begin with `galileo-inspect.json`,
then inspect its output before choosing placements or camera locations.
The launcher creates a new isolated run and uses the pinned Arena Docker image.
`ACCEPT_EULA=Y` refers to the existing Isaac runtime's terms, not the separate
BEHAVIOR asset license; only set it when that runtime use is authorized. Use the
sudo flag only when local Docker access requires it. It is process / scene
isolation, not a network sandbox: the host-network mode has no listening service
or DSH client and is used for public asset access on this workstation.
It does not call the tuned GR00T model or a DSH agent. Inspect its result artifact
and PNG files, not just the container exit code. A successful scene probe is not
a successful manipulation trial.

Use several operations as needed:

1. Inspect the actual composed USD hierarchy and physical components. Locate the
   robot, dynamic objects, colliders, supports and any articulated joints. Read
   measured poses and frames; distinguish authored USD transforms from post-step
   physics state.
2. Render at least an overview and views of task work points / occlusions. Open
   the actual saved images. Reposition a camera rather than infer hidden geometry
   from a single screenshot.
3. Propose concrete start / placement changes through the authoring request.
   Only whitelisted existing entities or supported registry assets may be changed.
   Keep a copy of the original scenario and the applied modification record.
   Probe an initial state before treating it as a benchmark spawn.
4. Inspect floor support and obstacle clearance along prospective paths, including
   the robot and payload envelope. Preserve every query's result and limitations.
   If the tool only checks a ray or approximate collision grid, retain that scope;
   do not promote it to a traversability guarantee for a walking humanoid.
5. Step only the bounded physics / standing probe permitted by the tool. Record
   instability or collisions as evidence against that proposed initial state.
   Never erase a failed probe and claim the original configuration was verified.
6. Save source identities, scene revision, seeds, preparation request, inventory,
   pose measurements, images, spatial probes and their hashes. Link claims to
   exact locations in these artifacts before authoring a “plausible” task.

When an older report has been relocated and its relative image file is missing,
use its run manifest to find the original media root. Search only the known
task-owned artifact directory if necessary, and verify the original recorded
SHA-256 before treating a candidate file as that observation. A matching filename
alone is insufficient. If recovery fails, mark the view unavailable and request
or capture a new observation; never describe an unseen or substituted image.

Hashing an inspection JSON binds the inspection, not every remote USD it names.
Before a reproducible evaluation freeze, bind the actual asset package / USD
dependency bytes (or a verified immutable package manifest), authored layer and
preparation inputs. A list of URLs or anonymous stage identifiers is insufficient.
New observations may still be useful authoring evidence before this freeze gate.

The current Galileo deployment starts beside the shelf and only has a tuned
box-to-blue-bin execution policy. An embedded dynamic electric drill exists in
the source background, but its existence is not a validated drill-grasp or
drilling capability. Most visible cupboards / bins have not been audited for
articulated manipulation. Never infer openability from their names.

## Preparing evaluation

An authoring pose edit is allowed only before a new trial. Evaluation consumes
the frozen preparation specification, then revokes authoring privileges. Random
starts must have ground support, noninterpenetration and a plausible reachable
manipulation approach; arbitrary uniform samples over the background's full
AABB are invalid. Do not reset a robot next to its target halfway through a task.
The same caution applies to a bounded grid: the scene's large ground plane can
produce a floor hit outside a wall. Prefer exact starts already observed inside
the scene and standing-probed; do not choose the farthest clear grid cells merely
to increase apparent navigation difficulty. Changing root XY/Z/tilt without the
associated joint posture is not replay of a settled robot state. Preserve the
preparation request and settling procedure as well as measured final poses.

Pure observation / geometry checks cannot establish robust loaded walking,
payload capacity, a grasp controller or successful release. Pilot those skills
under explicit development authority when needed, with real physics and a
declared controller. Mark demonstration-derived tasks as development data.

## Future scene adapters

- **Arena Lightwheel RoboCasa:** pin one layout / style and its asset dependencies.
  Existing DROID / GR1 examples do not imply G1 compatibility. Review physical
  articulation and object assets independently of their visual appearance.
- **BEHAVIOR / OmniGibson:** retain its native task / object-state semantics and
  asset license. Do not extract restricted scene assets into Arena. Keep a
  separate backend adapter and evidence mapping; record the actual robot used.
- Download completion is separate from installation, scene loading, interaction
  validation and policy support. Report each independently, and do not request
  credentials or accept dataset terms on the user's behalf without authorization.

Use the project's scene-asset download manifests to select exact versions. Do
not silently upgrade the previously accepted Galileo runtime while preparing
future scene resources.
