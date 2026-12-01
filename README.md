# ClawSpine

**An open-source robotics extension for DeepSeek Harness (DSH).**

ClawSpine gives a native DeepSeek Harness agent cameras, robot state, a unified Body Protocol (`v2`), and executable Low Reflexes without bolting on another chat UI or model loop. The agent keeps its standard tools, code execution, plugins, and subagents, while ClawSpine owns the robot boundary, safety supervision, and measurable execution path.

Built by **[SOARLAB at Nanjing University](https://www.soar-lab.org/)** and released under **[LGPL-3.0-or-later](LICENSE)**.

[Get started](docs/guides/getting-started.md) ·
[Documentation](docs/README.md) ·
[Architecture](docs/migration/ARCHITECTURE.md) ·
[PiPER Guide](docs/guides/piper.md) ·
[Contributing](CONTRIBUTING.md) ·
[OhMyBeni (MONDO Beni Stack)](https://github.com/NJU-SOARLAB/oh-my-beni)

![Native DSH trajectory beside the G1 robot Dashboard with first- and third-person cameras](docs/assets/native-dashboard.png)

*Actual native DSH / Isaac development run, September 2026. This screenshot illustrates the interface, not successful completion of the pictured task. [Provenance](docs/assets/README.md) · [Experiment report](docs/demos/thin-rsi-stage1-report.md)*

## What it provides

- **Native DSH integration:** Keep DSH conversations, tool trajectories, model selection, and plugin settings untouched while docking robot cameras, telemetry, and independent human stop controls right beside them.
- **ClawSpine v2 Body Protocol & EventBridge:** Platform-neutral body contract (`@clawspine/dsh-runtime/body-protocol`), native DSH inbox event routing (`interrupt` / `wake` / `ambient`), bounded tool waits with automatic background handles, and one-shot human-only resume authority.
- **Multi-embodiment adapters:** Ships with a persistent 100 Hz PiPER dual-arm Body Daemon (`playground/tools/piper`), a mobile/whole-body Unitree G1 / RoboDojo adapter, and the shared protocol used by **[OhMyBeni](https://github.com/NJU-SOARLAB/oh-my-beni)** for the MONDO Beni wheel-legged companion robot.
- **Provider-neutral & reproducible:** DeepSeek Harness is the runtime framework, not a locked-in model vendor. Isolated workspaces and an outer evaluator keep infrastructure failures separate from task success.

> This is experimental research software, not a safety-certified robot controller. Always keep a physical out-of-band E-stop ready when operating real hardware.

## Quick start

This release (`v0.2.0`) pins **Node 24**, **pnpm 11.7.0**, **DSH 0.2.2-rc.5**, and **Cordis 4.1.0**. Running full GPU physics simulation additionally requires the included [`playground/`](playground/) sources, an NVIDIA GPU / Docker runtime, and prepared Isaac/controller/scene assets.

```bash
git clone https://github.com/NJU-SOARLAB/claw-spine.git
cd claw-spine
corepack pnpm@11.7.0 install --frozen-lockfile
corepack pnpm@11.7.0 build

# Run PiPER persistent 100 Hz Body Daemon + DSH (works offline/mock too):
corepack pnpm@11.7.0 dsh:piper

# Or launch Isaac simulation + DSH after preparing simulator assets and accepting its EULA:
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs
```

Use `CLAWSPINE_DOCKER_SUDO=1` only if your Docker setup requires sudo. Existing provider settings and credentials inherit from `DSH_HOME` or `~/.dsh`, while native robot sessions and Web authentication stay isolated. Follow the [setup guide](docs/guides/getting-started.md) for prerequisites, model selection, and network access.

## Architecture

![ClawSpine ownership: outer evaluator, native DSH, thin robot services, and isolated simulation](docs/assets/architecture.svg)

DSH owns reasoning, sessions, and the tool loop. ClawSpine owns the robot service boundary, execution coordination, and observable state. Each robot platform owns its physical control loop. The outer experiment runner handles task dispatch and scoring rather than making decisions for the robot.

See [the canonical architecture](docs/migration/ARCHITECTURE.md) and [package map](docs/reference/packages.md).

## Verification & Development

```bash
corepack pnpm@11.7.0 check
```

The portable checks cover architecture boundaries, DSH ABI compatibility (`0.2.2-rc.5`), build and typechecks, package tests, launchers, documentation links, and secret scanning—without needing Isaac Sim or paid model APIs.

For a credential-free native Web UI smoke test with a scripted model and mock G1 platform:

```bash
cd playground
corepack pnpm@11.7.0 run test:web-ui
```

See [Contributing](CONTRIBUTING.md) for focused checks and experiment boundaries. Platform sources are versioned directly under [`playground/`](playground/README.md) so one ClawSpine commit or release tag identifies both the harness and platform code.

## Ecosystem & Companion Repositories

- **[OhMyBeni (`NJU-SOARLAB/oh-my-beni`)](https://github.com/NJU-SOARLAB/oh-my-beni):** Cross-platform Rust real-time stack, 3D cockpit, 15-state ESKF odometry, full-duplex DSP AEC voice, and native ROS 2 DDS bridge for MONDO Beni, pairing directly with ClawSpine `v0.2.0` (`DSH 0.2.2-rc.5`) via Git submodule.

## Documentation & Reports

- [Start and operate a local simulation](docs/guides/getting-started.md)
- [PiPER dual-arm Body Daemon guide](docs/guides/piper.md)
- [Native settings, observation access and logging](docs/demos/native-plugin-settings.md)
- [Recovery, reset and body posture](docs/demos/native-recovery-posture.md)
- [Wide-FOV stereo observations](docs/guides/cameras.md)
- [Concurrent native trials](docs/benchmarks/parallel-rsi.md) and [the first two-GPU report](docs/benchmarks/parallel-rsi-20260915-report.md)
- [Task design and evaluation](docs/benchmarks/scene-task-design.md)
- [Multi-scene infrastructure and its measured limits](docs/benchmarks/new-scene-infrastructure-20260912.md)
- [All guides, reference material and dated reports](docs/README.md)

## License & Third-Party Notices

Licensed under the **[GNU Lesser General Public License v3.0 or later (LGPL-3.0-or-later)](LICENSE)** (with incorporated GPLv3 terms in [`COPYING`](COPYING)).

Third-party frameworks, robot geometry, controllers, and scene assets retain their respective licenses; see [asset provenance](docs/assets/README.md).
