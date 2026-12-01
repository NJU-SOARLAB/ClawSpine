# 主仓库中的空间记忆适配器

`sidecar.py` 使用本目录的 r54 seed，并从已安装的 `spatial_memory_evaluation` 包导入上游公共组件；也可显式设 `SPATIAL_MEMORY_SOURCE=/path/to/pinned/checkout`。原临时目录结构不是运行要求。上游仓库未修改，commit记录于 `experiments/navigation-72h-20260917/consolidation-manifest.json`。

本地验证：`SPATIAL_MEMORY_SOURCE=... python3 -m unittest discover -s playground/benchmark/navigation/memory/tests -v`。这些测试使用合成检测器和mock云请求，不调用付费模型；实际r54能力的历史边界保留如下。

---

# Evidence Atlas r54 online memory sidecar

This directory adapts the selected `methods/gpt6-astra-high-3` source from the independent source clone at `../../src/spatial_memory_evaluation`, main `964ea5080ed0201d3110f2d5641916c2d6ce3ff9`. Its original selected auto-design source is `6ad0020cee2618ed42de401762e5d069fb80e2d1`. The original clone remains unchanged. `adapt_seed.py` reproducibly copies and adapts the seed under `vendor/`.

This is an actual reuse of the seed's detector/depth projection, object association, alternate views, caption lexical scoring, relation geometry, timeline and native query tools. It is not a second language Query Agent. The sidecar never receives private goals, whole-scene semantics, trajectories or evaluator results.

## Runtime

Run one private process per DSH instance **and episode**:

```bash
python3 control/memory/sidecar.py --stdio
```

The process inherits `BAILIAN_TOKEN_KEY` and either `CLAWSPINE_EMBEDDING_API_KEY` or `CLAWSPINE_EMBEDDING_API_KEY_FILE`. The run-private embedding credential file is available at `/home/user/develop/ClawSpineVLN72h/private/embedding-api-key`; do not copy its value into a manifest or command line. The selected fixed YOLOE detector is loaded using the upstream factory and `MEMFORGE_YOLOE_11L_SEG_PF_MODEL`; `CLAWSPINE_DETECTOR_DEVICE` defaults to `cuda:0`. No local language or embedding server is loaded.

Dependencies for lightweight tests are Python, numpy, Pillow, OpenCV, httpx, jsonschema and the cloned memory project's dependencies. Real detector use additionally needs the admitted worker's Torch/Ultralytics environment and fixed YOLOE-11L prompt-free segmentation checkpoint. Do not install another CUDA stack into the host or simulator environment blindly.

## JSONL protocol

Each stdin line is `{ "id": "request-id", "method": "...", "params": {...}, "timeout_seconds": 120 }`; stdout emits one `{id,ok,result}` or `{id,ok:false,error}` line. Requests are serialized, so an observation cannot enter a build that is already running. The caller must propagate the episode's remaining wall time as `timeout_seconds`; the sidecar's retries never extend this deadline. No large prompt, image data or provider response body is logged.

Methods:

| Method | Parameters / result |
| --- | --- |
| `init` | `instance_id`, `episode_id`, `instance_model` (`qwen3.8-flash` or `deepseek-v4.1-flash`), fresh `state_dir`; optional `dataset_id`, `split`, `max_observations` (1024). Returns native tool descriptions and input schemas. |
| `observe` | `observation_id`, `timestamp_seconds`, `rgb_path`, `depth_path`, `depth_unit` (`millimeters` PNG or `meters` NPY), `camera_to_world` (4×4), `intrinsics` (RGB 3×3), `camera_convention:"optical"`. Optional `depth_intrinsics` is required when resolutions differ; cameras must have coincident centers and optical axes. `pose_source` and `pose_quality` retain estimator provenance. Only explicitly admitted files are copied. Returns pending count. |
| `flush` | Build a new snapshot from all observations received so far, reusing only this episode's caches. A no-change flush is free. Call at a subgoal boundary and before a query when the desired observation horizon has advanced. |
| `query` | `tool`, `arguments` matching the native schema; optional `snapshot_version`, `current_position` (measured world meters). Returns native `packet`, `images`, `snapshot_version`, `observation_horizon_seconds`, model and position provenance. |
| `status` | Current identity, counts, completed snapshot, provider call/cache counts and usage ledger path. |
| `close` | Close clients and end process. A different model or episode always requires a new process and state directory. |

The four native query tools are `search_objects`, `search_views`, `inspect_evidence`, `search_timeline`. For example:

```json
{"id":"q1","method":"query","params":{"tool":"search_objects","arguments":{"query":"red chair near the table","target":"red chair","limit":4}}}
```

`query.images` contains absolute worker-local image paths, original package-relative paths and MIME types. **The DSH plugin must read these images and attach actual native image content to its tool result**; returning file names or text alone would lose the method's visual evidence. The packet retains object crops, scene context, normalized boxes, source times and depth-derived positions. Preserve snapshot IDs alongside object/frame IDs when making follow-up inspections.

RGB-D pose convention is optical camera +x right, +y down, +z forward, with camera-to-world transforms and world coordinates in meters. Habitat/OpenGL/Isaac camera quaternions must be converted by their adapter before admission. Intrinsics stay fixed during an episode. Observations must have distinct IDs and strictly increasing measured timestamps. The first admitted timestamp defines time zero; frame time is never inferred from task text.

The Habitat adapter uses `habitat/odometry.py:RGBDLocalOdometry` and never reads the simulator camera pose. It starts at identity in the initial optical camera frame, matches observed ORB features, obtains metric points from the previous depth image, and estimates the next transform with robust PnP plus current-depth consistency. Camera-to-local accumulates inverse PnP transforms. The frozen default quality gates require 12 inliers, 30% PnP support, 50% depth support, 2.5px RANSAC reprojection tolerance, and at most 1m/55° between accepted frames. Those gates are estimator choices, not guarantees of accurate localization. Drift is unquantified; featureless scenes, large motion and stale anchors can lose tracking. No action prior, true pose, global map, navmesh or semantic target enters this estimator.

Call `update(rgb, depth_m, intrinsics, observation_id=..., timestamp_seconds=..., depth_intrinsics=...)` for reset and every executed primitive, then expose the returned pose receipt with the captured observation. Its `source` is `estimated_rgbd_orb_pnp_v1`; `tracking_status` is `initialized`, `tracked` or `lost`. Lost tracking returns `camera_to_world:null` and keeps the previous anchor for possible recovery. The native plugin calls `ctx.clawspineNavigationMemory.ingestHabitatObservation(observation, options)` for each actor-visible RGBD response. This API requires sequence/unit identity, capture timestamp, RGB/depth PNGs, calibrations, `rgb_depth_registered:true`, and the estimated pose receipt. Repeated identical sequences are idempotent. Conflicting retries, cross-episode data, true-pose provenance and missing calibration are rejected. Lost frames are explicitly recorded as gaps in `observation_ingest.jsonl`, never fused at a stale pose. A query still receives past completed evidence with its original horizon.

RGB and depth may have different sizes and fields of view when their optical centers/axes coincide. The adapter maps feature rays with both camera matrices. Before canonical r54 fusion the sidecar resamples measured depth onto RGB rays using both calibrations, marking rays outside the depth image invalid. This avoids silently treating a size change as equivalent camera geometry.

Only completed snapshots are queried. A query requesting `before_seconds` selects a snapshot that was built entirely before that horizon; it never loads a later package and pretends filtering removes fusion leakage. If none exists, the result explicitly says `no_causal_snapshot`. GOAT retains the same process within its sequence; new sequences and other episodes start fresh.

The runtime accepts already selected observation keyframes, uses all admitted keyframes, and refuses an exceeded keyframe budget visibly. It does not silently subsample old observations or change frame IDs when a prefix grows. The upstream method's original 8√N sampling was replaced for this reason. The caller owns the declared keyframe schedule and its costs.

## Adaptations and accounting

- All object/frame/alternate vectors use the same cloud multimodal model, normalized **768** dimensions. No old 2048d vector is loaded.
- Captions and relation parsing call the **one immutable instance main model** through the Token Plan authenticated endpoint. `temperature:0` and `enable_thinking:false` are the common initial configuration; `init.enable_thinking` may be frozen to another shared condition before admission and must agree with the native DSH provider. Actual probes found Qwen rejects forced `tool_choice` while default thinking is on, whereas both accept explicit non-thinking. SGLang-specific parameters and local Qwen4B are removed. A mismatched actual response model invalidates subsequent operations even when an upstream optional caption stage catches the initial exception.
- Cloud caption scheduling caps each prefix build at two primary and one alternate caption candidates. The seed's subsecond local GPU compute budget would otherwise skip cloud captions; it was replaced by explicit request caps and the caller's remaining wall time. Embedding, detection and caption results are cached within this episode only. Cache keys include actual model/prompt/image content; no cross-model or cross-episode cache exists.
- `provider_usage.jsonl` is the canonical request-cost ledger, including retries, failed requests, actual model IDs, elapsed time, reported usage and input byte counts. Missing usage is `null`, never zero. Nested provider token details are subsets, not additional totals. Build reports may summarize the same calls; **do not add both copies**. Caption cache hits do not report the original call's tokens a second time.
- Transport failures / 429 / server errors receive at most two retries. The caller must account for build latency inside its trial deadline. The sidecar is synchronous; for an in-flight cancellation, terminate its private subprocess after the caller's grace period. Client transport closure does not prove the cloud cancelled compute, and final usage may remain unknown. Robotics stop/cancel must be handled separately by ClawSpine, independent of memory shutdown.

## Tests and admission status

```bash
python3 -m unittest discover -s control/memory/tests -v
```

Sixteen Python tests exercise actual r54 builder/query code with synthetic RGBD, a clearly labeled detector fixture and mocked cloud transport, plus numerical ORB/PnP fixtures. They cover immutable prefixes, all four image query tools, exact model binding, separate camera calibration, rigid pose validation, instance caches, provider deadlines, usage accounting, metric transform direction, cumulative image-motion estimates, tracking loss and recovery. Six Node24 tests cover real Python stdio, evidence image bytes, process cancellation/timeout, calibrated Habitat ingestion, duplicate retries, tracking-loss gaps and true-pose rejection. These are component tests, not real detector admission or navigation success. Receipts: `component-python.txt`, `component-node.txt`.

`probe_providers.py` uses one synthetic red image for bounded actual cloud capability tests. Receipts are in `../../reports/memory-provider-probe/`. Real YOLOE, native DSH image round-trip, Habitat/Isaac pose conversion and a scored episode are separate admission requirements and are not established by these component checks.

`memory-a1.yaml` and the immutable `deploy-memory-a1/` payload prepare an unscored scheduled admission of two real Habitat RGBD frames, estimated local pose, exact canonical YOLOE weights and two separate per-model prefix sidecars. `capture_rgbd.py` runs only in the existing Habitat environment; `admit_runtime.py` runs in the image's existing Isaac Python with a namespaced `--no-deps` overlay for Ultralytics8.4.54/OpenCV4.11/thop2.0.18. Torch/CUDA and the Habitat environment are not reinstalled. The shell cap is780s and scheduler cap840s,1GPU; cloud work is capped at240s per instance. All runtime logs/results stay in the run namespace. This is a detector/memory component admission using recorded sensor frames, not native DSH navigation execution or a scored replay. Root owns registration/submission and truthful terminal reporting. The generic job linter demands a Git checkout; this experiment explicitly authorizes sealed snapshots instead, and the job verifies every one of its192 source files by SHA256.

Real scheduled admission is now recorded in `memory-a2-terminal.json` (job52497,SUCCEEDED2026-09-17T20:00:41Z). Both exact models passed with2real RGBD frames,37canonical detections and37masks across those frames per model,2immutable prefixes and a historical query selecting snapshot1. Each model made6provider requests; all12requests and15,541known tokens were published once to the dashboard usage ledger. The actual device was NVIDIA L20Z; Torch2.7.0+cu128 and Ultralytics8.4.54 are recorded. The15° sensor turn yielded an estimated15.207° rotation,118PnP inliers,100depth-consistent inliers and0.758px median reprojection residual; it also yielded0.0161m spurious translation, so this is not an accuracy claim over full trajectories. The first attempt (job52496) remains FAILED for missing `httpx` before capture or model calls; a2 added a pinned HTTP/JSON-schema dependency closure without replacing Torch/CUDA. Native live DSH memory-tool image retrieval remains unverified. The4new bridge tests and4new plugin integration tests additionally pass within the full30Python/10Node Habitat component suite.
