# Official Arena remote-policy observation capture

`vla_isaac.recording_policy.RecordingActionChunkingClientSidePolicy` subclasses
the pinned Arena `ActionChunkingClientSidePolicy` without changing its model
requests, chunking, mapped command tensor, reset behavior, or physics. The exact
object returned by `super().get_action()` is returned to the original runner.
Only CPU copies of small measurements and one RGB frame at a time are retained.
There is extra CPU/I/O overhead; this is not an inference-latency benchmark.

Use it **inside the pinned Arena Docker image**, with `tools/vla_isaac` mounted
read-only and on `PYTHONPATH`. Keep the normal upstream environment and remote
policy options. The capture directory must be an explicit, new, empty absolute
directory in the task-owned writable output mount:

```bash
# Container-side arguments; keep the server and environment options unchanged.
/isaac-sim/python.sh isaaclab_arena/evaluation/policy_runner.py \
  --policy_type vla_isaac.recording_policy.RecordingActionChunkingClientSidePolicy \
  --remote_host 127.0.0.1 --remote_port 28555 \
  --num_episodes 1 --num_envs 1 --headless --enable_cameras \
  --device cpu --policy_device cuda \
  --capture_dir /output/official-observed-episode-01 \
  --capture_frame_stride 10 --capture_max_frames 200 --capture_video \
  galileo_g1_locomanip_pick_and_place --object brown_box --embodiment g1_wbc_joint
```

`CLAWSPINE_VLA_CAPTURE_DIR` is the optional environment equivalent of
`--capture_dir`. This path and the flags contain no provider credential.
Capture requires exactly one environment and `--num_episodes 1`; it refuses
multi-episode/step-count invocations. The capture sample/byte/frame limits stop
**recording only**, never add a simulation reset or alter the parent rollout.
Its default is at most 1,500 state/command samples, 200 frames, 256 MiB of data.
The small `capture.json` metadata is separate from that data-byte allowance.

Artifacts:

- `observations.jsonl`: measured robot/object world poses and velocities;
  all 43 named measured joint positions/velocities; the proposed, already
  mapped 50D command is a **separate, explicitly non-measurement event**.
- Exact public `remote_client.get_action` RPC attempts, completions and elapsed
  wall time. Handshakes and reset RPCs are not inference queries. Failed query
  records contain exception type only, never raw response/error text.
- Existing `robot_head_cam` RGB PNGs, sampled periodically without calling
  sensor update, rendering, or stepping. The recorder requires actual uint8
  RGB and never invents or substitutes missing pixels.
- Optional `camera-preview.mp4`, encoded with CPU ffmpeg from bounded PNGs.
  Preview timing uses simulation time, not inference/wall time. The original
  PNGs remain available. `capture.json` records video-encoder status.

## Important evidence boundary

The policy is called **before** each upstream `env.step`. Arena may autoreset
inside the final step, and the upstream runner calls `policy.reset` afterward.
That policy reset closes the capture without reading an already-reset scene.
The last captured state is therefore the **last pre-step state**, not terminal
state proof. No extra environment reset, step, teleport, force, control action,
contact sensor, termination rule, or physics change is installed.

Every report sets `physicalDemoAccepted=false`, `terminalStateObserved=false`,
and `contactsMeasured=false`. Even an upstream success-rate metric plus a video
or object/hand proximity is not a physical grasp/carry/place/release witness.
A separate episode backend with actual contact and terminal-before-autoreset
measurements is required for harness mobile-manipulation acceptance.

Recording errors disable observation and leave the parent's action/error flow
unchanged. A report can be absent/incomplete after a fatal process interruption;
do not infer success from Kit exit status or the mere presence of an MP4.

## CPU-only container contract tests

```bash
# Mount/copy tools/vla_isaac to /checks-vla inside the existing Arena container.
PYTHONPATH=/checks-vla:/workspace /isaac-sim/python.sh \
  /checks-vla/docker/test_recording_policy.py
```

These tests exercise the actual pinned chunk/client/state implementations with
a fake network client and CPU tensors. They bypass only the policy package's
unrelated asset-registration initializer (which otherwise starts requiring a
SimulationApp). They do not run a model, create a GPU context, or provide a
simulation/grasp acceptance result.

## Explicit-device/seed baseline entry

The pinned upstream example runner's parsed `--device`/`--seed` do not reliably
reach the registered environment configuration. For a recorded comparison,
`docker/run_recorded_baseline.py` uses the public parsers and builder, then
sets `cfg.sim.device`, `cfg.seed`, and `cfg.scene.num_envs=1` **before gym.make**.
It verifies the actual created environment against those choices before
constructing the policy, and invokes the unchanged public `rollout_policy`
exactly once for one episode. No controller, timestep, termination, model
command, extra reset, or extra step is introduced.

```bash
# Container-side. /probe is the read-only docker/ helper mount; use a new output.
PYTHONUNBUFFERED=1 PYTHONPATH=/checks-vla:/workspace /isaac-sim/python.sh \
  /probe/run_recorded_baseline.py --output-dir /output/recorded-baseline-01 \
  --device cpu --seed 42 --remote-host 127.0.0.1 --remote-port 28555 --capture-video
```

`recorded-baseline.json` is flushed and fsynced before environment/Kit cleanup.
It preserves the actual physics/control dt, physics device, seed, exact returned
official metrics, model RPC count, capture summary and completed cleanup calls.
`status=official-rollout-returned` means the public function returned, **not**
strict manipulation acceptance; `physicalDemoAccepted` stays false regardless
of any official proximity-based success metric. `kitCloseRequested` records
only the request: Kit can exit the process from `app.close()`, so neither stdout
nor a zero shell status substitutes for the JSON artifact.

The six pure container tests in `docker/test_run_recorded_baseline.py` cover
configuration-before-construction, refusing a mismatched actual device,
one-episode delegation, metrics-before-close ordering, failure preservation,
and bounded JSON serialization. They never start Isaac or a model.
