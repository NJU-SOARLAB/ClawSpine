# RSI Infra concurrency measurements — 2026-09-29

These are static Habitat infrastructure fixtures, not native DSH navigation scores.
All plots were generated with Matplotlib from retained per-task/request evidence.

| File | Meaning |
|---|---|
| gpu-ladder.png / .csv | 1/2 GPU, C4–1024, PNG6, N=max(64,2C); unequal finite batch sizes |
| gpu-knee.png / .csv | PNG1 fixed N512, C64/128/256, three provider repeats; two fixed-delay repeats |
| gpu-knee-phases.csv | Every individual optimized repeat, including all 429/errors |
| gpu-knee.json | Definitions, aggregate and individual data, descriptive candidate rules and input hashes |
| api-capacity.png / .csv | Pure API short bursts 4–1024, with separate DeepSeek keepalive32 comparison |
| time-shares.csv | Active-task disjoint stage fractions and phase wall overlap fractions |
| architecture.svg / .png | Strategy, logical admission, opaque snapshot, physical lane and provider boundaries |

Logical task window, physical resident lanes, configured provider cap and actual
body-sent request overlap are separate quantities. GPU activity is device telemetry;
RPC gate hold includes encoding/IPC and is not GPU kernel time. Valid tasks require
all fixed steps and valid tool responses. Failures are retained. Phase efficiency
excludes cold startup, platform queue, publication and cleanup; it is not billed GPUh.

Raw evidence: `/home/user/develop/ClawSpineEfficiency/rsi-infra-20260929/`.
Reproduction scripts there: `collect_ladder.py`, `plot_gpu_ladders.py`,
`plot_knees.py`, `analyze_time_shares.py`, `build_measurement_sections.py` and
provider audit scripts. `ladder/*/config.json` and `source-manifest.json` identify
frozen code and workload; output JSON/CSV preserve actual renderer UUIDs, snapshots,
API request traces and independent release acknowledgments.

Code-manifest hashes are explicitly named `frozen_code_manifest_sha256` in knee
JSON. `analysis_file_sha256` hashes its input statistics file, not experiment code.
The old pure API phases used different idle connection limits, so their curves
are exploratory. Optimized DeepSeek points are not spliced into that old curve.
