# OmniGibson adapter source

This directory preserves the small simulator adapter, native G1 controller
bridge, GR00T client dependency closure and their tests in the repository.
Main's `scripts/launch_dsh_omnigibson.mjs` now snapshots this maintained code,
alongside external verified controller assets and the independently installed
private-environment wrapper. Earlier runs retain their private source snapshots;
they are not retrospectively relabeled as runs of this repository copy.
The launcher source-selection tests pass. This maintained source was exercised
in the Rs_int ten-case infrastructure round and a separate unscored native DSH
gesture check: two actual GR00T queries, 31 native control steps / 124 physics
substeps, new observed frames, measured stop and Core release. The gesture itself
ended blocked; this is wiring evidence, not task success. See Main's
`docs/benchmarks/new-scene-infrastructure-20260912.md` and each run's
`omnigibson-inputs.json` for exact scope and source hashes.

`promotion-manifest.json` records the source and destination SHA-256 for every
promoted file. Upstream license files and original source manifests are retained.
The only production-file difference introduced during promotion is the default
state-root path: `runtime/probe_og_scene.py` uses `Path.home()` with an optional
`CLAWSPINE_OG_STATE_ROOT`, instead of one developer's absolute home directory.
The copied configuration test now resolves the maintained code by its own path.
These changed bytes are **not** the bytes tested in earlier GPU runs.

## Responsibilities and layout

- `runtime/serve_og_scene.py`: unchanged unified HTTP admission, original generic
  navigation servo, real GR00T execution, independent owner watchdog and measured
  drain/Core-release receipts. No task success judge.
- `runtime/og_scene_session.py`: native OmniGibson scene loading, the original
  G1 USD and 43 real joints, 50 Hz Homie and 200 Hz explicit IdealPD, real head
  RGB/depth and third-person presentation camera. No assisted grasp, environment
  joint-write skill, teleport or fake attachment.
- `runtime/probe_og_scene.py`: isolated authoring standing/camera probe and shared
  scene-loader helpers. Explicit preparation is not autonomous task execution.
- `runtime/og_unified_transport.py` and `og_native_navigation.py`: original shared
  transport and extracted pure navigation functions, with byte/AST provenance.
- `runtime/preflight_og_runtime.py`: imports the **actual snapshot** in the
  private CPU-masked environment and checks dependencies, serialization, action
  chunking, asset hashes and PNG encoding before GPU allocation.
- `g1-adapter/g1_bridge`: exact native 50D mapping and Homie/IdealPD dependency
  closure. `reference/` contains small public upstream source excerpts required
  by equivalence tests; these are not runtime imports or robot skills.
- `arena-policy-client/arena_policy_client`: original native GR00T wire format
  and chunking with bounded, single-worker socket ownership.

Scene data may change without introducing scene-named agents or task APIs.
The outer GPT developer/evaluator authors and audits tasks; native DSH + the
configured LLMs, ClawSpine plugins and robot policies are the harness under test.
Private task predicates/reference plans never belong in these runtime modules.

## Dependencies intentionally outside Git

No Conda environment, ONNX/GR00T weights, meshes, robot USD, encrypted BEHAVIOR
scene, dataset license key, API credential, run recording or private task file
is included here. Native OG must load licensed encrypted assets itself; this
adapter does not decode/export BEHAVIOR worlds for another simulator.

The validated private installation used Python 3.11, OmniGibson 3.9.2, BDDL 3.7.0,
Isaac Sim 5.1.0.0, Torch 2.7.0+cu128, NumPy 1.26.0, ONNX Runtime 1.30.0,
PyZMQ 27.2.0, msgpack 1.2.2 and PyYAML 6.0.2. Native environment metadata and
the exact pip/Conda locks are recorded outside the repository. Upstream package
metadata conflicts involving Pillow, packaging and websockets were disclosed;
they were not hidden by editing installed metadata. CPU preflight also records
the private environment's gymnasium 1.3.0 versus the reference client's 1.2.1.
Do not blindly reinstall or upgrade that environment from this document.

The installed launcher uses the state-root directory
`$HOME/.local/state/clawspine/omnigibson-development`. The Python helper also
understands `CLAWSPINE_OG_STATE_ROOT` when explicitly passed by its environment;
the current private wrapper/launcher does not expose an alternate-root option.
The installed root supplies licensed `data/`, the public robot USD,
the canonical native G1 model definition and assets. The launcher assembles the
following **outside Git**:

```text
snapshot/
  runtime/                    # the six runtime Python modules
  g1-adapter/g1_bridge/        # maintained source/config
  g1-adapter/assets/           # externally verified ONNX/URDF/meshes
  arena-policy-client/arena_policy_client/
  run-in-behavior.mjs          # independently installed private-env wrapper
```

The server derives its controller/client code roots from its snapshot location;
the native robot model keeps its canonical public URDF asset path. The body
snapshot must not accidentally contain tests, `reference/`, private evaluators
or license keys. Main's runtime snapshot allowlist owns that deployment boundary.
The launcher deliberately reads weights and the private environment wrapper from
the installed state directory, not from this repository.

## Checks and evidence limits

The promotion integrity check is read-only and needs Node only:

```sh
node tools/omnigibson/verify_promotion.mjs
```

Copied tests remain explicit CPU tests, not production fallbacks:

- `runtime/test_probe_configuration.py`: actual installed OG factory/controller
  contracts, path/precision guards and callback/cleanup behavior.
- `runtime/test_scene_session.py`: configuration parity, COM velocity conversion,
  real-step observer contract and presentation-only line-of-sight selection.
- `runtime/test_serve_og_scene.py`: source parity, authenticated admission/drain,
  cancellation, no late VLA action, and slow-physics wall-clock camera cadence.
- `g1-adapter/test_g1_bridge.py`: original pinned ONNX/numerical equivalence.
- `arena-policy-client/test_native_client.py`: original serializer/chunk parity
  over CPU ZMQ with explicitly synthetic **test-only** responses.

The last two tests expect the pinned Arena image's original `/workspace` source;
runtime source-parity tests expect the original shared modules at `/reference`.
Supply those read-only references and external verified assets when reproducing
the CPU checks. Do not remove assertions or substitute fake weights to obtain a
pass. The private runtime preflight must run with GPU masked before any launch.

Prior evidence establishes original G1 standing and head-camera rendering in
native `Rs_int`, not task success. A real DSH navigation attempt triggered a
correct stale-frame safety stop; its original record is preserved. The current
wall-clock cadence revision was validated in separately frozen native runs.
No algorithm/gain/threshold/prompt tuning or score reinterpretation is part of
this source promotion. Each new deployment records its own snapshot/import/GPU
validation; source publication alone does not prove a physical roundtrip.
