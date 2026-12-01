# Re-run the standalone Docker VLA physical baseline

This starts **only** the pinned Isaac/Arena/GR00T physical evidence test. It does
not start DSH, accept a Mission/HR instruction, or establish Harness admission.
It never reads DeepSeek credentials, modifies the host driver or `claw` Python
environment, or stops an existing Ollama/model service.

Prerequisites: Docker 29 with GPU 0 available through NVIDIA CDI, the prepared
Arena runtime and GR00T images, the verified G1 checkpoint, and at least
**24,000 MiB currently free VRAM on GPU 0**. This conservative admission check
is not a peak-memory guarantee; the script will fail rather than unload another
service. After its private model loads it requires another 12,000 MiB free for
the scene/rendering phase. CPU physics, GPU RTX rendering and GPU inference are
used; this is not GPU-PhysX acceptance.

```bash
cd /home/user/develop/ClawSpineDev/ClawSpinePlayground
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  bash tools/vla_isaac/docker/run_physical_baseline.sh
```

`ACCEPT_EULA=Y` must be supplied explicitly after accepting NVIDIA's applicable
license. The script never infers acceptance. `PRIVACY_CONSENT=N` remains separate.
If your user can already access Docker, omit `CLAWSPINE_DOCKER_SUDO=1`. The
containers run as the image's root user with `OMNI_KIT_ALLOW_ROOT=1`; this is
explicit and does not mean privileged Docker or access to the Docker socket.

The default images are:

- `clawspine/arena-vla-runtime:isaac5.1-aad4f25-rsl3.1.2` (runtime overlay)
- `clawspine/arena-groot:isaac5.1-aad4f25-gn16-e29d8fc` (private policy server)

The runner verifies the Arena revision label, records image IDs, and re-hashes
both pinned model shards before creating a container. It does not silently pull
or build missing images. The default model is
`$XDG_CACHE_HOME/clawspine/vla/models/groot-n1.6-g1-loco`, or
`$HOME/.cache/clawspine/vla/models/groot-n1.6-g1-loco` without XDG configuration.

Each run creates a fresh `mktemp` output directory under `/tmp`, then:

1. Creates the actual Galileo/G1 scene, renders the actual camera, and validates
   a bounded stand plus composed object/contact-path readiness.
2. Starts its **own** GR00T server on `127.0.0.1:28557`, checks native ping and
   the exact 50D chunk protocol without requesting synthetic inference.
3. Runs one bounded, real-VLA contact-witnessed episode. Acceptance requires the
   JSON physical witness, not prose, proximity, video, Kit exit zero, or an
   upstream task success-rate metric.
4. Cleans up only its exact names and matching per-run ownership labels, with
   the simulator first. It attempts native policy shutdown only after proving
   that container owns the loopback listener, then uses bounded Docker stop.
   SIGINT/SIGTERM/HUP use the same scoped cleanup. Artifacts are retained.

Cold containers still fetch NVIDIA scene/USD/material assets and compile
rendering/collision caches. The measured fresh scene-readiness startup took
about 5.5 minutes, versus under a minute with the earlier development cache;
do not expect a window or immediate robot motion from this headless runner.
The initial standing scene and the physical episode use separate fresh
containers, so asset setup can recur. To inspect live initialization, use
`sudo docker ps` and `sudo docker logs --follow <this-run-container-name>`.
The task's bounded stage timeouts remain in force.

Only the exact model directory is mounted read-only into the policy container.
Simulation gets the helper scripts/package read-only, its own writable output,
and the prior scene-readiness directory read-only. No home directory, SSH keys,
API credential file, Docker socket, or existing simulator environment is mounted.
An occupied port causes preflight failure; the existing listener is untouched.

## Optional support-sleep diagnostic

By default the upstream sleep configuration is preserved. The first strict run
observed an actual lift/carry/release but did not pass the full settling witness
because support contact reporting became zero after the rigid bodies slept.
For the explicit diagnostic profile, disable sleep **only** on `brown_box` and
`blue_sorting_bin`:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  bash tools/vla_isaac/docker/run_physical_baseline.sh --disable-support-sleep
```

This flag is never enabled implicitly. The helper records the affected bodies'
original/requested/measured settings; model, WBC, masses, friction, collision,
and witness thresholds are not changed. Keep these results distinguished from
the upstream-sleep baseline. See [CONTACT_WITNESS.md](CONTACT_WITNESS.md).

## Results and overrides

The script prints the output directory immediately after preflight. Inspect
`result.json`, `scene/arena-scene-readiness.json` and
`physical/physical-contacts.json`; the last contains actual contacts, camera
evidence, inference counts, witness status and cleanup evidence. JSONL/PNG/MP4
are retained under the same run directory. A failed or incomplete witness gives
a failing exit code even when Kit exits zero. `harnessAccepted` is always false.

Environment overrides:

- `CLAWSPINE_ARENA_RUNTIME_IMAGE`, `CLAWSPINE_GROOT_IMAGE`: already-built pinned images.
- `CLAWSPINE_GROOT_MODEL_DIR`: exact verified model directory.
- `CLAWSPINE_VLA_OUTPUT_PARENT`: existing output parent; each run still uses mktemp.
- `CLAWSPINE_VLA_POLICY_PORT`: an unused port, default 28557; binding stays loopback.
- `CLAWSPINE_VLA_SEED`: nonnegative integer, default 42.
- `CLAWSPINE_VLA_MIN_FREE_MIB`: initial VRAM requirement; may raise, not lower, 24000.

Host orchestration tests use mocked Docker/GPU executables, with no actual
container/model launch:

```bash
node --test tools/vla_isaac/docker/run_physical_baseline.test.mjs
```

These tests cover artifact gates, EULA/VRAM/port/model failures, scoped mounts,
ownership-label protection, opt-in propagation, and interruption cleanup. They
are not a replacement for a fresh real physical episode.
