# Route-preserving recovery development comparison — 2026-09-18

P2 is rejected under its preregistered exploratory rule. On one original R2R and
one original RxR development case, neither prompt produced a goal success, and
P2 reduced both models’ equal-case mean nDTW. These eight trials are unscored;
formal B0 remains228 planned/228 not-run. No selection or holdout was inspected.

| Suite | Model | Prompt | Success | NE (m) | nDTW | Steps | Terminal |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| r2r_ce | qwen3.8-flash | B0 | 0 | 0.455 | 0.000275 | 334 | timeout |
| r2r_ce | deepseek-v4.1-flash | B0 | 0 | 9.680 | 0.004112 | 500 | environment_terminal |
| rxr_ce | qwen3.8-flash | B0 | 0 | 12.353 | 0.372539 | 144 | native_trial_end |
| rxr_ce | deepseek-v4.1-flash | B0 | 0 | 13.877 | 0.120186 | 176 | timeout |
| r2r_ce | qwen3.8-flash | P2 | 0 | 4.382 | 0.032296 | 138 | stopped |
| r2r_ce | deepseek-v4.1-flash | P2 | 0 | 3.254 | 0.000182 | 499 | native_trial_end |
| rxr_ce | qwen3.8-flash | P2 | 0 | 10.186 | 0.234455 | 142 | timeout |
| rxr_ce | deepseek-v4.1-flash | P2 | 0 | 14.458 | 0.114460 | 31 | stopped |

All eight instances verified loaded prompts, exact models and frozen inputs,
and released. Actual worker GPUs were matching NVIDIA L20Z/driver580.105.08,
one GPU/two actors per arm. Each arm retained its full228-row ledger with four
attempted and224 unrun. The original500-primitive/600-second task budgets and
fresh per-trial memories were retained.

Qwen’s B0 R2R endpoint was only0.455m from the goal, but it timed out without
STOP. The declared success condition remains false; endpoint proximity does
not rescue that failure. P2 also produced no successful case. Mean nDTW over
the two preregistered development cases fell from0.186407 to0.133376 for Qwen
and0.062149 to0.057321 for DeepSeek. These are exploratory selection-rule
statistics, not pooled official benchmark success rates.

The609 native requests have41,523,413 known tokens and five unknown usage
records;57 memory requests have115,688 known tokens. All request keys include
trial identity, avoiding collisions when the same model runs multiple tasks.
Every recorded request was checked against the event ledgers; repeat ingestion
emitted zero events. Known totals are lower bounds where usage is unknown.

Full source/hypothesis/receipts/decision are retained under experiment-root
`control/habitat/prompt-authoring-a2/`. B0 remains unchanged. Further work should
diagnose fresh-observation/route-state use and terminal-action selection from
the recorded failures, not assume another prose-only recovery change is a gain.

Official asset/runtime admission remains incomplete. No H/E promotion or
population-level prompt improvement is established by these results.
