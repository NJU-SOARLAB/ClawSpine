# Independent native DSH trials

For new evolution rounds, start with the project's
[parallel-evolution skill](../../skills/parallel-evolution/SKILL.md). It separates
flexible research decisions from this first runner's concrete limits, carries
the session's deployment lessons, and describes shared NAS foundations/results.
This page remains the detailed reference for the current runner, not a universal
two-worker/one-task evolution policy. No global training skill is a prerequisite.

This is the first **single-task concurrent development benchmark**. It uses
ordinary native DSH sessions and the same G1/Homie Low Reflex interface as local
debugging. Workers do not introduce Mission/HR chains or another model loop.

```mermaid
flowchart LR
  F[Outer: frozen release + task batch] --> S[md-ai-kit parallel_map]
  S --> A[GPU worker A: private code + DSH + Isaac]
  S --> B[GPU worker B: private code + DSH + Isaac]
  A --> RA[Native trajectory + module revisions + physical evidence]
  B --> RB[Native trajectory + module revisions + physical evidence]
  RA --> R[Outer aggregate: all planned trials, outcomes, cost]
  RB --> R
```

## Ownership and isolation

- Each worker receives a deterministic shard (`trial index % WORLD_SIZE`). Only
  the natural-language user goal is sent to DSH. Scene initialization, task
  bookkeeping and measured goal judging stay in the outer dispatcher.
- Each trial has its own code checkout, editable module workspace, DSH home,
  native session, human settings, body credentials, ports, writable shader/cache
  directories and output. Dependencies/assets may share a read-only foundation.
- A native agent can call tools, write control code, register Low Reflexes or
  load ordinary DSH plugins. Before/after source hashes and native trajectories
  capture what changed. No automatic cross-worker promotion is implemented.
- An atomic trial claim prevents scheduler retries from silently starting or
  scoring the same trial twice. Interrupted attempts remain visible. Restarting
  an admitted experiment requires a new attempt/release, not overwriting results.
- Process groups are stopped independently. A timeout cancels native DSH and
  requests the existing independent human stop before process cleanup. Cleanup
  cannot turn a failed task into a success.

These are **trusted research process boundaries**, not a security sandbox for
adversarial self-modifying agents. Same-UID filesystem access is not prevented;
private evaluator separation is an orchestration convention in this version.
Cross-process core hot replacement, hostile agents, code promotion and full RSI
sandbox/concurrency security are not certified here.

## Launch interfaces

Normal local debugging still uses port **8889** and opens the native Dashboard:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

Select DeepSeek without requiring ChatGPT subscription state:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs \
  --model-provider deepseek-official --model deepseek-flash
```

`--gpu` chooses the Docker/NVML device. Scheduler containers use the same launcher
with `--runtime-backend process --isaac-python /path/to/pinned/python.sh` and an
explicit `--render-gpu INDEX`. CUDA visibility alone does not isolate Vulkan;
compare actual renderer, GPU UUID and PCI identity before accepting concurrency.
The process backend currently covers the native no-VLA path. It does not launch
nested Docker or silently substitute a different simulator/controller.

`scripts/cluster/benchmark_worker.py` is the platform `parallel_map` entry;
`worker.mjs` starts trials and `native-trial.mjs` dispatches through the normal
native user RPC. Workers use ephemeral loopback Web ports so concurrent jobs do
not collide; **8889 remains the interactive local default**, not a shared worker
port. Robot control backends remain loopback.

## Freeze and feedback

A release binds one ClawSpine Git SHA (including `playground/`), exact runtime/dependency identity, scene and
controller inputs, actual provider/model, observations, budgets and task list.
Its deployment descriptor supplies worker repository paths, Node/Python paths,
batch path and a private provider-key file reference—not secret bytes. Each
worker validates its Git commits before launching. Provider keys are injected
only into DSH, not simulator processes or repository files.

The current generated-source manifest covers the agent workspace. If a later
experiment permits editing main/platform code outside it, extend provenance and
actual-load capture accordingly; this collector does not yet certify arbitrary
core hot replacement or automatic candidate promotion.

The initial batch repeats the previously tested spoken goal:

> 把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。

It is **one task family**, regardless of repeat count. Results retain planned,
not-run, infrastructure-error, timeout and settled trials. Model self-reports
are not goal evidence: the outer evaluator records measured object containment
and motion, with bounding-box limitations stated. Infrastructure completion and
task success are reported separately. Initial/final module hashes and complete
native session records permit comparing independent evolution attempts.

## Resource policy

Use the system's configured `dev_A800` developer host to prepare the Beijing NAS;
run camera simulation on scheduler-allocated `baidu_4090` or RTX resources, not
on the developer host's A800 cards. The initial deployment used one GPU runtime
smoke and then two independent workers. Later rounds should reuse verified,
unchanged runtime evidence and check changed components, not repeat that fixed
sequence. Choose concurrency for the question/budget; do not allocate an entire
multi-card node for one trial.
Do not stop other users' jobs or silently increase the task budget after failure.

Default logs remain compact text, tool-used image attachments and sparse images.
Raw sensor archives are off. No high-rate video is required for this short batch.
Scheduler shader caches use private local scratch and are removed after owned
processes terminate. Interactive Docker retains a warm cache per selected GPU;
that path assumes one live simulator per GPU, as in this initial deployment.
If direct provider access fails, a separately owned authenticated relay may be
used for model traffic only; it must not expose the robot backend.

Use the developer/worker shared NAS as the default file handoff: stage immutable
foundation/runtime inputs once before allocation and let each worker write its
own result directory there. Do not shuttle full scene caches through the local
machine for every worker. Camera/control traffic stays on native interfaces,
not NAS file polling. The [NAS recipe](../../skills/parallel-evolution/references/nas-workflow.md)
records the verified site, alternate layouts, two-sided checks and the optional
`scripts/cluster/nas_handoff.py` seal/verify helper. It is not automatically called
by the existing worker, and its offline tests are not a fresh live-cluster test.

## Materialize a reproducible batch and scheduler job

`scripts/cluster/materialize.mjs` generates files only. It does not submit a job,
allocate GPUs, prepare worker clones, read a provider key, or modify a source
checkout. It targets the deployment's **md-ai-kit 2.1.1** `parallel_map` contract:
job-level `num_workers` / `num_gpus`, and task-level Python `entry` / CLI `args`.
The scheduler injects `RANK` / `WORLD_SIZE`; one worker requests one GPU. Fewer
GPUs than workers means the scheduler batches workers rather than giving one
worker a whole multi-card node.

Prepare a private input JSON. The following is a **template, not a runnable job**;
replace the commit placeholder and image reference before materializing:

```json
{
  "id": "galileo-single-task-20260914-attempt01",
  "main": {
    "path": "/absolute/local/ClawSpine",
    "commit": "REPLACE_WITH_FULL_PUSHED_MAIN_SHA"
  },
  "cluster": "baidu_4090",
  "image": "registry.example.invalid/research/isaac@sha256:REPLACE_WITH_IMAGE_DIGEST",
  "deploymentDirectory": "/data/nas_ray/project/clawspine/releases/attempt01",
  "workerRepositories": {
    "0": "/data/nas_ray/project/clawspine/workers/attempt01-rank0/ClawSpine",
    "1": "/data/nas_ray/project/clawspine/workers/attempt01-rank1/ClawSpine"
  },
  "nodeBin": "/data/nas_ray/project/clawspine/runtime/node/bin",
  "isaacPython": "/data/nas_ray/project/clawspine/runtime/isaac-python.sh",
  "providerKeyFile": "/data/nas_ray/project/clawspine/private/deepseek.key",
  "repeats": 2,
  "workers": 2,
  "gpuCount": 2,
  "wallSeconds": 300,
  "model": { "provider": "deepseek-official", "model": "deepseek-flash" }
}
```

Use actual prepared paths and image identities from the selected site's runtime
probe—not a same-named directory on another NAS. `baidu_rtx6000` is the other
accepted pool for this workflow. `nodeBin` is a directory containing Node 24;
`isaacPython` is an absolute interpreter/wrapper in the tested simulator runtime.
If using a caller-owned provider relay, optional `modelBaseURL` selects its
HTTP(S) base endpoint without URL credentials or query-string keys. Model IDs
are configuration, not a robot-semantic whitelist; the actual default for this
batch is `deepseek-official/deepseek-flash`.

### Explicit worker runtime and Conda preset

Shell exports on the submitting developer machine are not a worker configuration.
When the Isaac wrapper needs a separately prepared Arena tree or Python overlay,
add these optional fields to the input JSON (use paths from the selected NAS):

```json
{
  "runtimeEnvironment": {
    "CLAWSPINE_ARENA_ROOT": "/data/nas_ray/project/clawspine/runtime/arena",
    "CLAWSPINE_PYTHON_OVERLAY": "/data/nas_ray/project/clawspine/runtime/python-overlay",
    "CLAWSPINE_ISAAC_PYTHON": "/isaac-sim/python.sh",
    "PYTHONUNBUFFERED": "1"
  },
  "condaPreset": "isaaclab"
}
```

The materializer emits `runtimeEnvironment` as job-level `os_env_vars` and
`condaPreset` as job-level `conda_preset`, preserving both in `release.json` as
provenance. Values are serialized data, not shell commands. The four listed
environment names are the supported non-secret wrapper inputs; omitted fields
are not populated from the submitter's environment. Provider keys still come
from the separate private `providerKeyFile`. `RANK`, `WORLD_SIZE`, Ray options
and CUDA/NVIDIA visibility cannot be overridden through this surface; allocation
and rank assignment remain scheduler-owned.

The materializer does not install the Conda environment, open a remote runtime
path or certify the wrapper's contents. Confirm the requested preset exists and
the wrapper can import the pinned simulator on the target allocation. Check the
actual developer-host CLI version before submission: a different local CLI is
not proof that the target deployment has the declared `2.1.1` interface.

### Deployment mirrors without changing source identity

If the scheduler cannot fetch the verified source `origin`, the repository can
additionally specify `deploymentURL`, for example:

```json
{
  "main": {
    "path": "/absolute/local/ClawSpine",
    "commit": "REPLACE_WITH_FULL_PUSHED_MAIN_SHA",
    "deploymentURL": "file:///data/nas_ray/project/clawspine/mirrors/frozen-main.git"
  }
}
```

This changes only `git_workspace.repos[].repo_url`; the full pinned commit
remains unchanged.
Clean local HEAD and an independent fetch from the original `origin` are still
required. `release.sourceVerification` retains the original verified URL plus
the separate deployment URL, marked `deploymentVerification:
"not-verified-by-materializer"` when the URLs differ.

An unmounted NAS mirror may be declared, but that is **not** a verified mirror.
Before submitting, the deployment operator must independently check that the
scheduler can reach it and that it supplies the same pinned commit; the worker
must still verify its checked-out SHA. Preserve that remote verification receipt
beside the release. Do not infer reachability from a same-named local path or
replace a missing mirror with an unpinned branch. URL-embedded credentials and
query-string keys are rejected; no mirror credentials enter the release files.

```bash
node scripts/cluster/materialize.mjs \
  --config /absolute/private/cluster-input.json \
  --output-dir /absolute/private/new-release-directory
```

The source worktree must be clean, including untracked files, with `HEAD`
equal to the specified full 40-character SHA. Each SHA is independently fetched
from its own `origin` into a fresh temporary bare receiver. A forged/stale local
`origin/main` reference cannot establish publication. Fetch failure does not
silently skip verification or alter the caller's checkout. Generated source
provenance contains repository URLs and paths, never URL-embedded credentials.

The output directory is exclusively created with mode `0700`; files use `0600`:

| File | Meaning |
| --- | --- |
| `batch.json` | Frozen single-task repeats, provider/model, seeds and wall-clock budgets |
| `release.json` | Git identity, independent verification, foundation/worker paths, runtime image and opaque key-file reference |
| `job.yaml` | md-ai-kit 2.1.1 `parallel_map` job, pinned `git_workspace` repository and worker entry |
| `materialized.json` | Written last; hashes and byte lengths of the three files, explicitly `submitted: false` |

An existing directory or dangling output symlink is rejected without overwrite.
A partially written output remains for diagnosis; use a new directory for the
next attempt. No raw key is read by the materializer: `providerKeyFile` maps to
the existing worker's `providerEnvFile` field and may reference a path mounted
only on the target cluster. The deployment operator must protect and provide
that file separately. Do not put credentials directly into JSON or job YAML.

`deploymentDirectory` is where these files will exist on the scheduler's NAS;
it defaults to the local output directory when materializing directly on shared
storage. If local and deployment paths differ, transfer the generated files to
a **new** target directory and verify `materialized.json` hashes before submitting.
The local generator does not claim to have verified an unmounted remote path's
existence, ownership, available assets or registry pull access.

Prepare the unified checkout at `deploymentDirectory/foundation/ClawSpine`
before submission. Central maintains its own
source checkouts and currently rejects `git_workspace.repos[].dest_dir`, despite
that option appearing in an older client's Git utility. Foundation files are read-only **by experiment contract**;
DSH runs against separately prepared per-rank ClawSpine checkouts, each with the
same pinned commit and built dependencies. Use a normal `git clone` for each
private worker. Keep each worker checkout writable and separate for evolution;
never symlink `playground/` to a shared foundation. The earlier dated report used sibling checkouts;
its recorded paths and observations remain unchanged.
Worker parents, foundation and results must not overlap. The materializer neither
creates the worker clones nor installs a same-UID security sandbox. Provisioning
must actually prepare those paths and verify their runtime dependencies before
GPU allocation. A declared image digest is pinned; an explicit version tag is
accepted but marked `runtime-digest-not-yet-verified`, never treated as a verified
immutable image merely because its name looks versioned.

After reviewing the generated job, confirming a one-GPU runtime smoke and
checking current resource availability, submission remains an explicit step:

```bash
md_ai_kit submit /absolute/private/new-release-directory/job.yaml
```

The defaults are two independent 300-second attempts of one task, not ten
different tasks. Changing repeats or budgets creates a new release; do not edit
an admitted batch in place. Aggregate against the original planned denominator.

## Acceptance status

The [first two-GPU report](parallel-rsi-20260915-report.md) records actual stereo
GPU acceptance, two native Flash trials, one complete physical feedback chain
and zero completed box transfers. It also records a post-trial repair to the
shipped native plugin example. A scheduler success or unit test is not a task
success, and the corrected example was not used to retroactively rescore a trial.
