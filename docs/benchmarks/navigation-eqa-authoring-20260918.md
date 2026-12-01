# Native EQA development execution — 2026-09-18

Both exact models executed the original EQA development question through native
DSH, but neither submitted an answer. This is an unscored task failure, with no
formal B0 or holdout claim. Both private simulator instances released.

| Model | Terminal behavior | Primitives | Answer actions | Answer accuracy | Native requests | Known native tokens | Unknown usage |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| qwen3.8-flash | 600-second timeout | 212 | 0 | 0 | 63 | 5,575,970 | 1 |
| deepseek-v4.1-flash | 500-primitive exhaustion | 500 | 0 | 0 | 88 | 7,481,876 | 0 |

Job52585/task61485 ran on one measured NVIDIA L20Z with two independent actors,
using B0, fresh memory, the declared answer-text-to-original-vocabulary mapping,
and the original600-second/500-primitive budgets. The scheduler pool name was
`aliyun_sh_h100`; hardware identity came from the worker receipt.

The actual native contexts advertised `navigation_answer`, and observation tool
results contained the public `answer_options` and answer-ID semantics. Both
models received image-bearing generation requests. Thus this failure does not
establish that the answer interface was missing; the models did not invoke it.
No private answer was supplied by the outer developer or substituted afterward.

All151 native requests (13,057,846 known tokens, one unknown usage record) and
52 memory requests (105,236 known tokens) were ingested idempotently. Explicit
scheduler events bound672.573 seconds /0.186826 GPUh. Compact28-file readback
and both evidence archives were verified; full transcripts and answers remain
in scoped private artifacts. The228-row batch retains226 unrun rows.

Evidence is in experiment-root `control/habitat/native-goat-eqa-a2/`:
`eqa-terminal.json`, `eqa-public-interface-audit.json`, and `usage-summary.json`.
Geometry/runtime/evaluator admission remains incomplete, and formal B0 remains
228 planned/228 not-run. GOAT's separate prospective metric clarification is
covered in [the terminal-metric audit](navigation-goat-terminal-metrics-20260918.md).
