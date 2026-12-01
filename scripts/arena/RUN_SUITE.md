# Fixed native-DSH task suite

`run-suite.mjs` submits exact predeclared task instructions through the supported
DSH `session.prompt` API. These are authentic native user-message events, **not
manual browser typing**. The runner never calls a model tool, dispatches an
internal Supervisor run, supplies actuator actions, or injects terminal results.

Start the owned Arena deployment separately. Keep the actual DSH window showing
the native conversation and both real cameras. A scored run additionally needs
an actual visually inspected screenshot proof:

```json
{
  "schema": "clawspine.dsh-three-view-render.v1",
  "runId": "the-current-launcher-run-id",
  "windowId": 12345,
  "origin": "http://127.0.0.1:37915",
  "observedAtMs": 1234567890000,
  "nativeConversationVisible": true,
  "firstPersonVisible": true,
  "thirdPersonVisible": true,
  "verifier": "the-actual-inspector",
  "method": "actual selected-window screenshot visual inspection",
  "screenshotPath": "/absolute/actual-screenshot.png",
  "screenshotSha256": "actual-64-character-sha256"
}
```

This example is a schema, not verification evidence. The screenshot must match
the current run, origin and selected window and be inspected within ten minutes
before starting. Its hash is checked and an unchanged copy is preserved.

```sh
node scripts/arena/run-suite.mjs \
  --run-dir /absolute/owned/arena-run \
  --output /absolute/new-scored-directory \
  --mode scored \
  --window-id 0x12345 --display :99 \
  --xauthority /absolute/private/Xauthority \
  --render-verification /absolute/actual-render-verification.json
```

Scored mode requires a fresh deployment with no prior task admission/skip and
always keeps all ten cases in the denominator. It refuses existing output
directories. Each recording starts before the exact user instruction and must
report a persisted first encoded frame before submission. It continues for three
seconds after the native terminal turn. Failed and blocked recordings remain.

The task result joins native user request ID, native Mission terminal, actual
model-sourced HR delegation and camera observation, one Core/backend admission,
correlated real VLA queries, strict physical witness, and post-Core release.
Raw per-physics data are hashed for a separate independent replay. No prose,
idle indication, cancellation acknowledgement, or predicted grasp proves success.

Between cases the runner waits for fresh, available empty Core resource holders,
idle native Agents and a terminal/no-episode backend. Only then may its private
fixture administrator prepare the next preregistered scene. An LLM-blocked case
with no physical admission is durably marked through `skip-unadmitted`; it never
gets a fabricated physical/Core receipt. There are no physical or user-prompt
retries and no replacement of earlier outcomes.

Output is `suite-result.json` plus ten task directories where reached. Unreached
cases remain visibly `not-run`. Each task has the exact submission, selected
native traces (without request headers/system snapshots/raw provider streams),
recording report/video, and correlated receipts where actually available.
`accepted` remains **false** until the independent physics and per-video visual
audits are completed. `preliminaryOnlineAcceptance` is explicitly provisional.
Rehearsals may omit capture or select `--task-id`, but never count as scored trials.

Reusable exports include `runOneTask`, `requireNoAuthority`,
`findNativeSubmission`, `findMissionTerminal`, and `validatePhysicalJoin`.
Run the host-only regression tests with:

```sh
node --test scripts/arena/run-suite.test.mjs scripts/arena/dsh-client.test.mjs
```
