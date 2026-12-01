# G1 native freshness diagnostic repair — 2026-09-18

Job 52589 ran two unscored native development missions with `qwen3.8-flash`
and `deepseek-v4.1-flash`, the frozen semantic-native-a2 sources, 43-DoF G1 and
Sonic. Both reached their 600-second native deadlines; neither established
semantic completion. Existing trial verdicts and their two-model denominator
remain unchanged. Qwen's boundary was not released; DeepSeek's was released.
Later cleanup does not revise either boundary.

The retained physical event traces contain 13 Qwen and two DeepSeek stop
requests with the combined observation-stale/human-stop reason. They omit the
exact health poll that rejected the observation. Subsequent healthy reads do
not identify that earlier failure. The gateway preserves capture clocks and
stream health, and the backend recalculates stream ages on observation reads.
The precise rejected field and latency source remain unproven.

The prospective isolated source now records one `native-first-stale-event/v1`
diagnostic per accepted physical invocation at the existing rejection branch.
It retains the exact decision-time monotonic age, producer clock/sequence and
all required stream ages/thresholds, plus simultaneous human-stop evidence.
Only observation metadata and invocation identity are emitted; no image, pose,
private goal or credential is copied. The freshness predicate, two-second
threshold, stop request, stopping/release path and practical Sonic configuration
are unchanged. Diagnostic sink failure cannot suppress the stop. Pending
admissions and human-only stops do not consume a first-stale record.

Validation: TypeScript build and typecheck; 25 focused checks including the real
native service's polling branch against a synthetic loopback body. This fixture
proves diagnostic integration and the unchanged stop call, not physical motion
or navigation improvement. The full platform package has 114 passing tests
under its expected `umask 022`; an initial run under host `umask 077` failed the
unrelated existing test that expects a newly created fixture file to be 0644.

The launcher already pipes native stdout and stderr to private `runtime/dsh.log`.
The next actual mission must freeze this new source and retain that log (or
extract only structured stale events into its private evidence); the previous
compact collector and evidence archives did not include the log. No running
job, sealed release, historical result or frozen baseline was changed. No new
simulator, precision smoke or model call was launched for this repair.

Run-scoped audit: `control/g1/freshness-a1/` in the independent Navigation72h
workspace. It contains source hashes, preserved evidence references and the
explicit unproven causal state. Actual mission evidence remains required before
any further diagnosis or claim that navigation improved.
