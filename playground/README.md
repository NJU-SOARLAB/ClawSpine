# ClawSpine Playground

Robot platforms, simulation backends and scene configurations for
[ClawSpine](https://github.com/NJU-SOARLAB/claw-spine).
These sources are tracked directly in the main repository's **playground/**
directory, not as a second independently configured agent system.

## Layout

```text
ClawSpine/
├── packages/                       # Native DSH plugins and robot services
├── scripts/launch_dsh_rsi.mjs       # One-command DSH + headless simulation
└── playground/                     # Platform sources, versioned with ClawSpine
    ├── packages/platform-g1-*/     # G1 platform / ROS / native body adapters
    ├── tools/vla_isaac/            # Isaac 5.1 + Arena backend, cameras, scenes
    │   ├── scenes/                # Galileo and Lightwheel scene descriptions
    │   ├── docker/                # Simulator entry point and image recipes
    │   └── vla_isaac/             # Common transport and controller services
    ├── tools/omnigibson/           # BEHAVIOR / OmniGibson backend
    ├── tools/robodojo/             # Pinned RoboDojo benchmark and basic tests
    ├── tools/sonic_isaac/          # Optional SONIC controller integration
    ├── g1_humanoid/                # ROS / older experiment configuration
    └── third_party/LeggedLab/      # Locomotion source and LFS checkpoints
```

The default native RSI scene is Galileo Lab, composed by
[`galileo-single-box.json`](tools/vla_isaac/scenes/galileo-single-box.json).
Environment adapters expose the same robot navigation/manipulation interface;
task judges stay in the outer ClawSpine benchmark runner. iPlanner is retired.
No VLA is required for the direct Low Reflex native RSI path.

## Clone and run

Clone the private SOAR repository:

```bash
git clone https://github.com/NJU-SOARLAB/claw-spine.git
cd ClawSpine
git lfs pull
corepack pnpm@11.7.0 install --frozen-lockfile
corepack pnpm@11.7.0 build
# After preparing Isaac/controller assets and accepting their terms:
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs
```

The launcher builds the platform, prints the port 8889 browser entry and opens
the Dashboard in a graphical terminal. Develop the platform from this unified
checkout so its relative links resolve the root DSH packages.

See the parent's `docs/guides/getting-started.md`, and these platform guides:

- [Isaac / Arena setup and unified backend](tools/vla_isaac/UNIFIED_SCENE_BACKEND.md)
- [Stereo camera and depth interface](tools/vla_isaac/STEREO_CAMERA.md)
- [OmniGibson integration](tools/omnigibson/README.md)
- [RoboDojo benchmark](tools/robodojo/README.md): 42 tasks / 54 configurations;
  official ARX X5 simulator smoke, separately evaluated from G1.
- [SONIC integration](tools/sonic_isaac/README.md)

## Code, assets and development

This repository stores adapters, scene descriptions and small fixtures—not a
copy of Isaac Sim, the Arena asset library or downloaded BEHAVIOR datasets.
Those stay in external caches / runtime images with their original terms.
Existing tracked `.pt`, `.pth` and `.onnx` files use Git LFS; other controller
weights and large scenes follow their backend setup guide. Do not add credentials
or runtime image archives to Git. Third-party code/assets retain their licenses.

From this directory, `corepack pnpm@11.7.0 install --frozen-lockfile`, then
`corepack pnpm@11.7.0 build` / `typecheck`. Camera CPU tests run with the pinned
Isaac image's Python; portable platform tests run with Node 24. Neither proves
physical task success.

Commit Playground and root changes together in ClawSpine. Each concurrent worker
checks out its own complete repository tree. Do not share a writable simulator
or evolving source checkout.
