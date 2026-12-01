# Basic robot skills

This directory contains reusable policy interfaces and their model-facing documentation.
Weights and third-party environments live in an external cache, outside Git.

`catalog.json` lists the allowed skills. A native launch copies the documentation and
plugin to `agent-workspace/basic-skills/`, and writes `deployment.json` with the actual
controller and inference endpoint. `list_basic_skills` reports both. Installation does
not imply that a backend is running. The model may use either skill, combine them with
its own modules, or leave them unused.

| Skill | Interface | Runtime |
| --- | --- | --- |
| [SONIC](sonic/SKILL.md) | Existing navigation / whole-body / Low Reflex tools | SONIC ONNX controller on the same G1 articulation |
| [π0.5](pi05/SKILL.md) | `pi05_infer` | Official OpenPI `pi05_base`, no additional fine-tuning |

The SONIC deployment runs balance when movement is requested. There is no mandatory
model-level SONIC planning call. π0.5 inference does not execute robot actions; the
agent chooses its inputs and how, or whether, to use its output through the robot tools.
This library supplies no task plan, grasp solver or G1 mapping for π0.5.

Use the native launcher with `--controller sonic --sonic-model-dir DEPLOY_DIR`
and `--pi05-endpoint http://127.0.0.1:PORT` after starting the local policy service.
An ordinary launch without those options still documents the installed skills and
reports unavailable backends honestly. See the π0.5 setup script and server help.

Official sources: [SONIC](https://github.com/NVlabs/GR00T-WholeBodyControl),
[OpenPI checkpoints and inference](https://github.com/Physical-Intelligence/openpi).

The [first local experiment](../docs/benchmarks/basic-skills-local-20260915.md)
records successful policy preflights, an incomplete box transfer and a SONIC drain
that did not reach measured release. Treat this as an experimental integration;
a timeout or process shutdown is not proof of physical stop.

The [fresh encouraged-policy trial](../docs/benchmarks/basic-skills-encouraged-20260915.md)
used `--encourage-pi05` on the single-trial runner. It demonstrates actual π output
use and model-written feedback correction, while the physical transfer and final
drain remain incomplete. The workspace receives `AGENT_README.md` as its README,
so new task sessions receive interface guidance without past experiment reports.
