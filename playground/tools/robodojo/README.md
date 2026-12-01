# RoboDojo in ClawSpine Playground

This optional benchmark integration pins RoboDojo's **42 simulation tasks / 54
configurations** (12 randomized variants), its XPolicyLab wire protocol, Isaac
Lab fork, CuRobo fork and asset revision. The native RoboDojo embodiment is
`dual_x5` (two ARX X5 arms). The integration supplies source/asset acquisition,
inventory and integrity checks, a real WebSocket protocol smoke, an isolated
Isaac Sim task/robot/camera/action smoke, and a native DSH evaluation entry point.

The native DSH entry uses the official dual-X5 embodiment and its joint / native
CuRobo end-effector control interfaces. It does not map G1 actions to ARX joints
or reuse the G1 benchmark score. Task judging stays in the outer evaluator;
DSH receives the public task goal and documented observations, without private
success predicates or reference trajectories. Existing Galileo, kitchen and
OmniGibson results remain separate. The maintained
[benchmark inventory](../../../docs/benchmarks/README.md) records the current
validation status; an available launcher is not a successful task verdict.

## Open a native DSH task

From the `ClawSpine` repository root, after preparing the sources, assets and
simulator image described below:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  corepack pnpm@11.7.0 dsh:dojo \
  --task stack_bowls --seed 0 --layout 0 --record-ui
```

This starts an isolated RoboDojo simulator and native DSH session. Open the
printed first-authentication link and enter the task in the native conversation.
The current official public goal is available to that session in `TASK.md`; you
can ask it to perform the current task.
`--record-ui` records the actual DSH browser window, including its conversation
and live simulator observations. It is separate from the simulator-only
three-camera smoke recording documented below. Keep the launcher running while
using the session; Ctrl-C stops its owned services and finalizes the recording.

For a bounded evaluation, let the outer launcher submit the official public
goal through the native DSH user entry and collect the official result:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  corepack pnpm@11.7.0 dsh:dojo \
  --task stack_bowls --seed 0 --layout 0 \
  --record-ui --evaluate --wall-seconds 300
```

Use `corepack pnpm@11.7.0 dsh:dojo --help` for the current model, run-directory
and task configuration options. The actual configured model and source/runtime
versions belong in each run's evidence. A timeout, refusal or incomplete stack
is retained as that trial's outcome. A single task/seed/layout run does not
produce RoboDojo's full official benchmark score.

`--task-context 'Public guidance for this attempt'` optionally appends operator
guidance to an evaluated task, for example encouraging capability exploration
before attempting the goal. It is recorded separately from the unchanged official
instruction in `experiment.json`, and becomes part of the native user message.
Include it in experiment comparisons and reports; never put private evaluator
facts or reference solutions in this public context. `--wall-seconds` accepts up
to 1800 seconds, measured from native dispatch rather than simulator startup.

The launcher inherits `agent-default-model` from the invoking DSH home's
`settings.yaml`, including its reasoning effort. Use `--provider-dsh-home` to
select another configuration or `--model-provider`, `--model` and
`--reasoning-effort` for an explicit per-run override. It never silently swaps a
text-only model for a vision model. In the pinned DSH catalog, `deepseek-v4-pro`
is text-only: native UI camera images still display, but the model receives
image-omission placeholders. Visual task evaluation needs a configured model
whose real route supports images (the pinned `deepseek-flash` catalog entry does).
Image attachments in the UI alone are not evidence that the tested model saw them.

The default Web port is **8891**, separately from the usual G1 instance on 8889.
`--no-auto-title` disables the optional background model request that names a
new DSH conversation. This is useful when recording a provider experiment with
only the task's model requests; it does not change the selected task model.
`--run-dir` requires a new directory; otherwise a private run directory is made
under `~/.local/state/clawspine/robodojo-dsh/`. The launcher freezes the first-party
runtime packages and simulator adapter, records dependency links and source
hashes, and preserves failed starts. `--list` lists the official inventory;
`--prepare-only` checks the DSH profile without starting physics.

The previous [2026-09-16 recorded smoke](../../../docs/benchmarks/robodojo-20260916-recorded-smoke.md)
exercised measured-position holds without DSH. It remains evidence only for that
scope. A separate [native DSH acceptance run on 2026-09-16](../../../docs/benchmarks/robodojo-20260916-native-dsh.md)
passed all 14 interface checks: the actual `deepseek-official/deepseek-v4-pro`
session, with reasoning effort `max`, read real robot state, independently issued
five joint-control and five EE-control steps, and read the resulting state.
The two chunks each advanced 0.2 seconds of physics; EE execution recorded ten
successful arm IK calls and both chunks released their resources. The outer
dispatcher issued no robot actions.

That run includes a visually reviewed, fully decoded **77.67-second native DSH
window recording**, 2560 × 1440 at 15 fps. The UI displays one selected RGB view
with all three official cameras available in the selector. Six camera attachments
were returned, but the pinned model route is text-only; this is not evidence of
visual perception by the tested model. The development diagnostic retains
`taskSuccess=null` and contributes zero episodes to benchmark scoring. A separate
180-second official stacking attempt returned score 0, with no robot actions
before timeout. Both results and their separate native DSH recordings are in
the linked report; this one attempt is not the full 42-task benchmark.

## Native interface acceptance

For a separate native control-interface acceptance run, use:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/robodojo/validate-native.mjs --task stack_bowls \
  --wall-seconds 300 --record-video --run-dir /absolute/new-native-acceptance
```

Run that command from the repository root. It asks the configured native model
to inspect the robot and perform joint/EE holds through the published tools,
records the real DSH window, and correlates native tool results with actual body
receipts. Its `taskSuccess` is always `null` and its benchmark denominator
contribution is zero. A text-only model can exercise proprioceptive control here;
that does not prove image perception or bowl stacking. `native-acceptance.json`
lists every acceptance check and missing piece of evidence.

## Prepare

From `ClawSpine/playground` (Python 3.10+ and Git LFS):

```bash
python3 tools/robodojo/robodojo.py setup
python3 tools/robodojo/robodojo.py list
python3 tools/robodojo/robodojo.py download-assets
python3 tools/robodojo/robodojo.py status
python3 tools/robodojo/robodojo.py runtime-sources
python3 tools/robodojo/robodojo.py doctor
```

Parent workspace convenience: `corepack pnpm@11.7.0 bench:robodojo list`.
`test:robodojo` checks local contracts and, when set up, the actual upstream
registry and official client command resolution. No simulator starts in these
commands except the explicitly invoked simulator smoke below.

Default external cache: `~/.cache/clawspine/robodojo`. All commands accept
`--cache /absolute/cache`. Source is fetched from immutable Git revisions;
every selected source file is verified against its Git blob ID. The XPolicyLab
checkout contains only the communication/utilities/demo adapter, not all 40+
policy implementations or their checkpoints. Runtime source archives have pinned
SHA-256 digests. Source changes make validation fail instead of being overwritten.

`download-assets` fetches the complete **Assets/** tree: 15,365 files,
41,269,513,111 bytes (38.44 GiB) at the pinned revision. This includes all
evaluation layouts, objects, robots, materials, rooms, sensors and support
trajectories. Native Git LFS batches the download; rerunning resumes missing
objects. There are 11,611 unique LFS payloads (28,522,361,749 bytes); the working
tree expands shared payloads to their declared paths. Allow space for both the
LFS cache and the 38.44 GiB working tree. An independent SHA-256/size pass
validates every materialized asset.
For the official China mirror use `download-assets --mirror modelscope`. Its
source revision is pinned too, and every payload must still match the original
HF LFS hash. Both methods reuse the same verified external LFS object cache.
Training demonstrations under `data/` and learned policy checkpoints are separate
downloads and are not needed for benchmark infrastructure tests.

For a smaller setup use `download-smoke-assets`: 217 files / 464,495,655 bytes,
covering the official `stack_bowls`, seed 0, layout 0 and its source dependencies.
An asset manifest records whether the cache is complete or smoke-only. Do not run
two asset download commands against the same cache at once.

Use `--output /absolute/new-report.json` to preserve a command report. Reports
are never overwritten by the CLI. Downloaded bytes stay outside Git.

## Basic tests

The protocol test uses the actual pinned XPolicyLab server and synchronous
client over a real loopback WebSocket. It verifies RGB bytes, joint actions and
reset. It requires no GPU/model and labels its observations as synthetic.

```bash
python3 -m venv /absolute/robodojo-protocol-venv
/absolute/robodojo-protocol-venv/bin/pip install -r tools/robodojo/protocol-requirements.txt
/absolute/robodojo-protocol-venv/bin/python tools/robodojo/policy_smoke.py \
  --output /absolute/new-protocol-result.json
```

The simulator image derives from ClawSpine's already prepared Isaac 5.1 runtime
image. It adds dependencies under `/opt/robodojo-deps`, leaving Torch, NumPy and
USD in the base intact. It loads RoboDojo's pinned Isaac Lab and CuRobo sources
through the read-only cache mount. Build and run on the existing Docker/CDI host:

```bash
sudo -n docker build --network host \
  -t clawspine/robodojo:isaac5.1-ee67a1468510-planner2 tools/robodojo
python3 tools/robodojo/run_smoke.py --sudo \
  --image clawspine/robodojo:isaac5.1-ee67a1468510-planner2 \
  --policy-python /absolute/robodojo-protocol-venv/bin/python \
  --steps 10 --output /absolute/new-simulator-run
```

The native launcher defaults to this planner-enabled image. It pins
`cuda-pathfinder==1.4.2` (required by `cuda-core==0.7.0`) and exposes the existing
Isaac CUDA headers/libraries through a standard `CUDA_HOME`, without replacing
Torch. To derive it from an already installed historical smoke image, use
`docker build -f tools/robodojo/Dockerfile.planner -t clawspine/robodojo:isaac5.1-ee67a1468510-planner2 tools/robodojo`.
Keep the old smoke tag and failed run evidence intact. Each run records its
actual image ID; importing a planner module alone does not verify CUDA kernels.

The runner owns one uniquely named container and one policy server on an
ephemeral loopback port, with a 600-second wall budget. It records the actual
image ID and launches one official `stack_bowls` environment, one pair of X5
arms, all three official cameras and the first official layout. Its measured
joint-position hold policy sends absolute joint/gripper targets through the
upstream client and `EvalEnv.take_action`. Native task reward initialization is
preserved, and executed action counts and elapsed physics time must agree.

This bounded **development smoke** disables CuRobo planner creation via upstream
`need_planner=false` because it uses joint actions. It retains the real robot,
physics, task, cameras and action execution; it does not exercise EE planning.
It produces initial/final PNGs, resolved configuration, simulator/policy logs,
integrity preflight and cleanup receipts. `taskSuccess` remains `null` because
the task episode is intentionally truncated. Never interpret `passed` here as
stacking success. The earlier development attempts are retained in the dated
parent report.

For a recording of all three real simulator cameras, add `--record-video` and
use `--steps 100`. The host needs `ffmpeg` and `ffprobe`. The recording contains
the initial observation and each subsequent control observation, at the official
25 Hz observation rate: 101 frames / 4.04 seconds of video for 4.00 seconds of
physics. Raw camera frames and the encoded three-view MP4 are kept in the new
run directory. This records a measured-position hold test; the arms remain
nearly stationary and the recording does not demonstrate task completion.

```bash
python3 tools/robodojo/run_smoke.py --sudo --steps 100 --record-video \
  --image clawspine/robodojo:isaac5.1-ee67a1468510-planner2 \
  --output /absolute/new-recorded-simulator-run
```

## Evaluate a learned policy

Use RoboDojo's official `scripts/robodojo.sh client` against an explicitly
configured XPolicyLab server, starting with `--dry-run`. Additional policy
adapters must come from the same pinned XPolicyLab revision. Full EE evaluation
also needs CuRobo's complete runtime dependencies/planner initialization and
`utils/update_embodiment_config_path.py` in a **separate writable run snapshot**;
the smoke image alone is not an acceptance claim for every policy/task.

Record robot, action mode, task/config, seed/layout, observation settings,
checkpoint and source/image IDs alongside results. Keep each run directory.
The upstream summarizer selects latest runs and averages completed cells, so its
partial table must not replace an experiment's preregistered denominator.
Official full benchmark summaries use three seeds and 42 task cells per seed;
generalization cells combine 25 standard + 25 randomized episodes.

## Provenance and terms

- [RoboDojo source](https://github.com/RoboDojo-Benchmark/RoboDojo/tree/ee67a1468510da7624a089164402359f2afc72c8)
- [Official documentation](https://robodojo-benchmark.com/doc/usage/)
- [Pinned assets](https://huggingface.co/datasets/RoboDojo-Benchmark/RoboDojo/tree/0a709fe7863f6c869a8d141676585a883fce4270/Assets)
- [XPolicyLab](https://github.com/XPolicyLab/XPolicyLab/tree/432f82b1758c5b1202e42a3dfe014546dbc50871)

The pinned source LICENSE and packaging metadata say MIT, while its README
describes non-commercial research terms. The asset card declares Apache-2.0.
Those discrepancies are recorded in `upstream.json`; retain all upstream notices
and use this local integration for research/evaluation. No gated terms are
automatically accepted, no assets are redistributed, and scene/code licenses are
not assumed to license third-party training data or checkpoints.
