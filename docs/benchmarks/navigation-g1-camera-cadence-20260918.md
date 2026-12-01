# G1 camera freshness: measured cause and rejected cadence candidate

Both models in unscored semantic mission job52711 timed out after600seconds.
Qwen executed1,963 control steps and moved0.613m net; DeepSeek executed1,673 and
moved1.167m. All16/8 admitted actions stopped/released, and both actual task
boundaries were already released. This does not establish semantic completion.
The105 generation requests contain5,920,811 known tokens and one aborted Qwen
request with unknown usage. Qwen fails the strict wire-validity check; DeepSeek
passes execution validity while still failing to complete the native mission.
There is no memory sidecar in this G1 configuration. Usage reingestion emitted0.

The new diagnostics retained16 exact rejected polls (Qwen13, DeepSeek3). Every poll matched a
physical cancellation for the same invocation. Snapshot/pose ages were fresh
(450–1,012ms), and no human stop was present. Right-eye or third-person camera
streams were2,000–2,198ms old against the unchanged exclusive2,000ms threshold.
All16 polls contained two adjacent camera batches: newer left-eye streams and
older right/third-person streams. Five rejected only the third-person stream.

The running source publishes camera encodings serially. Its performance mode
also waits an additional500ms after completing a camera batch before starting
the next one. These facts identify the specific observation-stream gate and
producer behavior behind these cancellations; they do not prove the historical
a2 cause, the exact cost of every encoding step or a semantic task solution.

An experimental candidate anchored camera scheduling to the start of each
batch, removing the post-processing wait. A meaningful throughput regression
then rejected it: with synthetic0.9s camera work and0.01s control work, the actual
active-loop branch advanced351 control ticks under the original schedule but
only11 under the candidate, spending98.9% of its time in capture. These are
scheduling-fixture measurements, not physical trial results. The default
unfrozen source was restored byte-identically. The exact candidate diff remains
in `control/g1/freshness-a2/start-to-start.experimental.patch`; do not launch it.

Four deterministic checks execute the actual scheduling branches for fast,
slow and over-budget producers. They preserve actual acquisition timestamps,
including observations that genuinely remain stale, and establish the physics
starvation counterexample. The initial65 related component checks also passed,
but did not establish throughput and therefore did not justify adoption.
No simulator, model or new job was launched by these checks.

The next repair hypothesis is to keep rendering/acquisition on the simulator
thread while moving encoding of immutable captured buffers into a bounded
single-worker queue. Original timestamps and the existing freshness stop must
remain intact; queue saturation cannot relabel stale pixels or delay physical
stopping. Acquisition versus encoding costs are not separately measured yet,
so this is a design hypothesis, not implemented or validated behavior. Its
future ordinary mission must preregister both stale-stop incidence and
control-step/simulation-time progress against a3 under the same task and budget.
No extra precision smoke or threshold relaxation follows from this evidence.

Exact first-model evidence remains `control/g1/semantic-native-a3/causal-readback-qwen.json`;
both terminal outcomes are in `control/g1/semantic-native-a3/terminal.json`.
Prospective source audit: `control/g1/freshness-a2/repair.json`. Bounded future-only
phase instrumentation and four portable checks are prepared under its
`phase-timing-a1/` directory. Private logs and task data remain scoped artifacts.
