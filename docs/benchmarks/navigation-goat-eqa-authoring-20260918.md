# Original GOAT and EQA native authoring — 2026-09-18

Four native development trials finished and released their bodies. Neither model
completed the GOAT sequence or submitted an EQA answer. These are unscored
development outcomes; formal B0 remains 228 planned and 228 not run.

Jobs 52584 (GOAT) and 52585 (EQA) each used one GPU with two independent native
DSH actors, one per exact model: `qwen3.8-flash` and `deepseek-v4.1-flash`.
The actual `nvidia-smi` worker GPU was **NVIDIA L20Z**, with 81,559 MiB visible
memory and driver 580.105.08, despite the scheduler pool name `aliyun_sh_h100`.
This hardware receipt does not separately establish renderer device identity.

The source archive SHA-256 was
`f2a7c2a8998e1b395ae551ee0f1342a86247155fdf1de62ac26c390f0507694e`.
Both jobs used unchanged B0 prompt bytes, SHA-256
`fc3150914c9f202cadf6851b206f123afc92c3ba247f3e1e943771387e2f4171`.
All four receipts verified source, prompt and actual model bindings. Every
model received image-bearing native generation requests and chose its own tools.
GOAT retained 1,800 seconds and 5,000 primitives for its complete original
10-subgoal sequence; EQA retained 600 seconds and 500 primitives. Actors had
independent sessions and memory. Original episode inputs, the declared RGBD
extension and EQA answer-vocabulary mapping remained frozen.

| Suite | Model | Recorded outcome | Primitives | Subgoal/answer result |
| --- | --- | --- | ---: | --- |
| GOAT | Qwen | Timeout | 488 | One `SUBTASK_STOP`, two goals delivered, 0/10 subgoals successful; sequence incomplete. |
| GOAT | DeepSeek | Early `STOP` | 170 | No `SUBTASK_STOP`, one goal delivered, 0/10 subgoals successful; sequence incomplete. |
| EQA | Qwen | Timeout | 212 | No `ANSWER` action; raw accuracy 0. |
| EQA | DeepSeek | Primitive exhaustion | 500 | No `ANSWER` action; raw accuracy 0. |

The scheduler marked both jobs `SUCCEEDED`, meaning their job shells completed.
The raw EQA DeepSeek body status is `environment_terminal` and the native trial
status is `completed`; the action trace establishes primitive exhaustion without
an answer. These aliases are preserved. Both Qwen trials retained their cleanup
fallback errors, followed by independent final released receipts.

Each complete job ledger retains 228 rows: two attempted and 226 not run.
The two GOAT receipts each retain all 10 original subgoals, including failed and
unattempted entries. Both raw `task_success` and `composite_success` are false.
The [prospective GOAT reporting correction](navigation-goat-terminal-metrics-20260918.md)
therefore does not alter these outcomes.

GOAT's explicit scheduler terminal event was 01:45:25.520 UTC; EQA's was
01:25:25.111 UTC. Their RUNNING-to-terminal GPU intervals total **0.708473
GPU-hours**, with two actors sharing each job's GPU. Native usage totals 325
requests and 26,697,633 known tokens; three requests have unknown usage.
Memory usage totals 76 requests and 123,319 known tokens. Every recovered
request has exactly one corresponding usage event, and repeating both ingestors
emitted zero additional events.

All 56 compact files were recovered and hash-verified before the four private
evidence archives (76,955,376 bytes). Private native traces, body traces,
memory ledgers, images and task data remain in the experiment's private evidence
tree; no continuous video or scored result is claimed. Aggregate receipts are
under `control/habitat/native-goat-eqa-a2/terminal-summary.json` in the enclosing
experiment root. Scene/runtime/evaluator admission and broader task performance
remain separate unresolved requirements.
