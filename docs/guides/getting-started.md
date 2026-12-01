# Getting started

This guide starts an ordinary DSH coding-style session connected to a simulated
G1, with its Dashboard beside the conversation. It does not start a benchmark or
automatically issue a motion command.

For RoboDojo and other evaluation environments, use the
[benchmark inventory](../benchmarks/README.md). It lists each launch path,
prerequisites, last measured result and current limitations.

## Prerequisites

| Layer | Requirement |
| --- | --- |
| JavaScript workspace | Node `>=24 <25` (tested `24.15.0`), Corepack and pnpm `11.7.0` |
| Native framework | DSH `0.1.5-rc.2` / Cordis `4.0.2`, installed from the pinned lockfile |
| Platform sources | Included under `playground/`, with their own pinned dependencies |
| GPU simulation | Linux NVIDIA driver, Docker with NVIDIA GPU support, the prepared Isaac image and licensed scene/controller assets |
| Model | An authorized provider route, selected through native DSH configuration |
| Portable helper tests | Python 3.10+ and pytest; this is not the retired Python Agent runtime |

The repositories intentionally exclude simulator images, model checkpoints,
large scene downloads and credentials. The G1 platform setup lives in
`playground/tools/vla_isaac/UNIFIED_SCENE_BACKEND.md`; follow it before
attempting a GPU launch. Asset sources and terms are tracked by the
[scene asset workflow](../../scripts/scene-assets/README.md). Set `ACCEPT_EULA=Y`
only after you have reviewed and accepted the simulator's license terms.

## Install and inspect

From your ClawSpine checkout:

```bash
corepack pnpm@11.7.0 install --frozen-lockfile
corepack pnpm@11.7.0 build
node scripts/launch_dsh_rsi.mjs --help
```

Use the lockfile; a raw independently installed DSH version does not include this
workspace's [tested compatibility patches](../../patches/README.md). The launcher
normally builds both local workspaces before creating an isolated runtime.
`--skip-build` is only for unchanged, already-built source.

## Start the simulator and Dashboard

```bash
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs
```

If Docker requires passwordless sudo in your configured environment:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

The default scene is Galileo single-box, with headless Isaac and the configured
whole-body controller; it is not a SONIC deployment merely because the interface
accepts a body-height target. The launcher prints its actual model/controller
configuration and creates one native session. Keep the terminal running; Ctrl-C
stops this launch's owned services.

The native workspace includes an optional [basic policy library](../../basic-skills/README.md).
`list_basic_skills` reports SONIC / π0.5 interfaces and their actual backend availability.
Select a SONIC deployment with `--controller sonic --sonic-model-dir DEPLOY_DIRECTORY`;
connect a separately started π0.5 service with `--pi05-endpoint http://127.0.0.1:8115`.
The model decides whether to query the policy. The default controller remains Homie V2.

In a local graphical terminal the Dashboard opens automatically after readiness.
SSH/headless terminals print the links instead. `--no-open` disables automatic
opening and `--open` explicitly requests it.

Use the printed **first-authentication link** once, then bookmark
`http://127.0.0.1:8889/`. The authenticated root discovers the real robot and opens
the default native session plus Dashboard without special fragments. Manual
session/layout choices are preserved. A new isolated deployment may require its
new first-link authentication; no second robot account is needed.

## Models and credentials

Native provider configuration is inherited from the invoking `DSH_HOME`, or
`~/.dsh` by default. Select the desired available model in DSH. The launcher's
default route remains explicit; inheriting a key does not silently change it.
Check `--help` for launch-time provider/model options in your version.

```bash
# Select another existing DSH configuration source
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs --provider-dsh-home /path/to/dsh-home

# Do not inherit user-home provider settings
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs --no-inherit-providers
```

Keys belong in native credential storage or environment references, not command
arguments, scene JSON, task prompts or Git. Model discovery is not a successful
generation test. If a model disappears after a transient provider failure, see
[catalog troubleshooting](../demos/native-gpt6-catalog.md).

## Operate and recover

The native conversation is the robot task entry point. Chat and Trajectory show
the same session's reasoning/tool calls; the Dashboard shows current physical
state, not an alternative transcript. Start with observation requests before
admitting motion. A telemetry connection can remain healthy while human stop is
latched—connectivity and motion permission are different indicators.

Use **Settings → Plugin Settings → ClawSpine** for observation access, privileged
information, reset permission, asynchronous simulation, rendering and storage.
Privileged scene information and full sensor archives default off. Tool-used
images and sparse snapshots remain available without archiving every frame.

The Dashboard's **Reset simulation** button explicitly resets the entire owned
world while retaining the native session and generated files. It appears only for
a simulation with restart support and is disabled when restart permission is off.
**Resume robot** instead releases a human stop through health revalidation without
resetting scene objects or replaying cancelled motion. Neither action is evidence
of task completion or recovery of a physical robot. In-memory Low Reflexes need
re-registration after reset. Follow
[recovery and posture](../demos/native-recovery-posture.md) for the exact human
stop/restart boundary and current Dashboard controls.

## LAN and Tailscale

The launcher prints detected private-interface and Tailscale URLs for the current
machine. Use those actual addresses; do not copy old report IPs. Native first-link
authentication is host-specific, so use the link for the address you will access.
Only the Web UI is exposed; body and lifecycle services remain on loopback.

```bash
# Keep the Web UI local to this host
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs --web-access local

# Add an existing exact private DNS name to native Host trust
ACCEPT_EULA=Y node scripts/launch_dsh_rsi.mjs --trusted-host robot-lab.example
```

An allowlisted hostname does not create DNS, firewall rules or Tailscale ACLs.
Read [network configuration and test boundaries](../demos/native-dsh-startup.md)
before sharing access. HTTP on a plain LAN is unencrypted; share authentication
links only with trusted users. Verify access from the actual remote device.

## Verify the right layer

- `corepack pnpm@11.7.0 check`: portable repository checks; no robot or paid LLM.
- `test:web-ui` in the sibling workspace: native DSH browser with a scripted
  provider and fake robot; not GPU acceptance.
- A real simulator observation/reset smoke: checks infrastructure, not autonomous
  manipulation success.
- A versioned model-in-loop trial: requires actual model/tool/physical receipts
  and an outer judge. See [task design](../benchmarks/scene-task-design.md).

When reporting a problem include source commit, actual model ID, run identifier,
redacted error and the relevant small textual receipt. Do not upload the full
credential store or an unbounded raw sensor directory.
