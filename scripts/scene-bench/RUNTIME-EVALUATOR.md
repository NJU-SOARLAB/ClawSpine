# Outer runtime evaluator: unified skills experiment

These modules belong to the experiment orchestrator. They are **not** imported
by the robot platform, Mission Agent, HRs, navigation skill or manipulation skill.
The backend exposes measured scene state; it contains no benchmark task judge.

This is a separate runtime evidence contract, not an automatic replacement for
the design/admission audit in `CONTRACT.md`. A `not-admitted` kitchen candidate
manifest remains unready; passing offline evaluator fixtures does not grant
physical feasibility, robot standing, semantic review or benchmark admission.

## Candidate compilation

```bash
node scripts/scene-bench/kitchen-runtime-candidates.mjs \
  --inspection-dir /absolute/actual-kitchen-inspection/output \
  --output-dir /absolute/new-candidates-directory \
  --robot-id g1
```

The input must be the real `clawspine.kitchen-asset-inventory.v1` export. It binds
every required joint to an existing prim, SI unit, source limit and inventory
pointer. Output files are `private-runtime-candidates.json` and
`public-missions.json`; the latter is exactly `{id, missionText}` for each case.
No fixture path, target value, reference plan, score or hidden reviewer answer
may be copied into a native task message or the tested harness configuration.

The ten cases preserve the earlier inspected fixture briefs, including
appliance access, inspection/restoration and multi-work-point diagnostic goals.
Before any execution, case 10 was revised from a human-paced pause to robot-led
refrigerator-drawer inspection and restoration, so the ten-case experiment needs
no invented human completion event. Human-release evaluation remains available
for separately registered interactive suites. These cases predominantly share one articulated-contact
motor family. There are no loose payloads or loaded-navigation claims. All
physical feasibility and calibrated difficulty claims remain pending until
actually reviewed/probed; the 80% plausibility target is not manufactured.

The candidate opening/closing tolerances are deliberately broad, but **still
require semantic review against actual views and reachable access** before
freeze. A precise hidden threshold is not justified merely by anchoring it to
the word “open.” Any required changes must occur before the admitted run.

## Native evidence input

The native DSH trace reader writes an **outer derived artifact**, never an LLM
self-report:

```json
{
  "schemaVersion": "clawspine.scene-native-evidence.v1",
  "trialEpisodeId": "preregistered-outer-trial-id",
  "sourceArtifactId": "native-trace",
  "sourceArtifacts": [
    {"id":"native-trace","path":"/absolute/native-trajectory.json","sha256":"64 lowercase hex characters"}
  ],
  "submission": {
    "ingress":"native-dsh-user",
    "text":"exact spoken mission",
    "sessionId":"actual-session",
    "messageId":"actual-message",
    "sourceArtifactId":"native-trace",
    "monotonicMs":1234567
  },
  "executionTerminals": [
    {
      "physicalInvocationId":"actual-Core-linked-invocation",
      "resourcesReleased":true,
      "controllerQuiescent":true,
      "terminalRecorded":true,
      "sourceArtifactId":"native-trace"
    }
  ],
  "userEvents":[],
  "semanticReviews":[]
}
```

The submission time is Linux monotonic milliseconds, not UTC. If absent, wall
budget reporting uses the earlier prepared snapshot conservatively and explicitly
labels that fallback. The trace reader must verify the native session/user/tool
and Core correlation; setting the booleans from model text is invalid. A blocked
model turn with no physical command has an empty `executionTerminals` array and
is **not a physical robot trial**.

The maintained collector is `unified-native-evidence.mjs`:

```javascript
const collected = await collectUnifiedNativeEvidence({
  dshHome, outputDir: newPrivateDirectory, robotId,
  requestId, expectedUserText: task.missionText, trialEpisodeId,
  submissionMonotonicMs,
  expectedModels: {
    'mission-operator': { provider, model },
    'mission-agent': { provider, model },
    'hr-navigation': { provider, model },
    'hr-manipulation': { provider, model },
    'hr-safeguard': { provider, model },
    'hr-maintenance': { provider, model },
    'vision-observer': { provider: actualVisionProvider, model: actualVisionModel },
  },
  // Omit by default. Add only actual dispatched events authorized by the frozen
  // neutral user-release protocol, never an automatic hidden continuation.
  allowedUserReleases: [
    { kind: 'user-release', requestId: actualReleaseRpcId,
      text: '看好了，可以收起来了。', monotonicMs: releaseDispatchMonotonicMs },
  ],
});
```

All model IDs are the actual frozen IDs, including Vision Observer's potentially
different model. The collector uses official read-only native Session v3
persistence. It exports all seven available native Agent sessions with `0600`
permissions into a new `0700` directory; full exports can contain provider
configuration and are private evidence, **not public report attachments**.

It joins `invoke_vision_observer` to the actual Vision Observer plugin invocation,
model responses, read-only observation host results and `vision_observation`
terminal. Request counts include actual linked Vision and asynchronous Safeguard
settlements, not just the original six Agent files. Missing invoked branches fail
the strict read; an Agent being present in the directory does not count as an
invoked model request.

Neutral user releases must match real `source.kind=user` records with the exact
RPC ID and text in the **same Mission Operator conversation**. No other user
messages after the primary task are accepted in that captured trial. A release
can share the current turn or start another native turn. Each distinct authorized
turn may have one real `submit_mission` tree; the reader preserves all resulting
Mission UUIDs, HR branches and physical command receipts instead of silently
retaining only the first Mission. A release without an actual new host branch
does not create a fictional Mission or robot action.

The backward-compatible `missionRunId` / `missionReport` describe the primary
turn. `missionRunIds`, `missionTrees` and `authorizedUserMessages` contain all
authorized dialogue trees. `userEvents` contains hash-bound native release
metadata with `physicsSampleBindingRequired: true`; the audit adapter binds each
release's monotonic time to the last real admitted simulator observation at or
before its dispatch, with a following measurement required. It supplies the
outer identity and observation sequence, never inserts an event into DSH or the
simulator. Goal timing and human presentation/hold criteria are still checked by
the separate evaluator.

## Loading and auditing actual artifacts

```javascript
import { loadUnifiedTrial } from './unified-audit-adapter.mjs';
import {
  auditRuntimeTrial, runtimeSuiteSummary, renderRuntimeReport,
} from './runtime-evaluator.mjs';

const trial = await loadUnifiedTrial({
  manifest, taskId, backendDir, nativeEvidencePath,
});
const result = await auditRuntimeTrial({ manifest, taskId, trial });
const summary = runtimeSuiteSummary(manifest, results);
const reportMarkdown = renderRuntimeReport(manifest, results);
```

`backendDir` contains actual `ready.json`, complete `audit.jsonl` and
`events.jsonl`. These are loaded and hashed, not replaced by target values.
The adapter checks:

- Exact scene source hash, backend run, scene ID, robot ID and G1 43-DoF identity.
- Actual PhysX tensor joint measurements and unchanged authored limits in SI.
- Monotonic source clock and physical step counts. Render-only duplicate physical
  sequence values are retained as distinct observation records, never counted as
  extra physics or motion.
- Every command's actual admission, counters, measured stop, backend release
  acknowledgment and corresponding native Core terminal. Multiple commands may
  naturally cycle `admitted → draining → closed`; that is not scene authoring.
- No post-preparation authoring physics, automatic task resets, pose edits or
  unacknowledged development intervention. A development intervention invalidates
  scoring instead of rescuing a failed task.

The outer trial sequence is an observation index; `sourceSequence` remains the
raw physics step. Retain both when linking a camera observation or user event.

### Streaming input infrastructure revision

`UNIFIED_AUDIT_IO_VERSION` is now `clawspine.unified-audit-stream-io.v1`.
`loadUnifiedTrial()` parses and hashes JSONL one bounded UTF-8 line at a time;
it no longer converts the entire physics journal to one V8 string. Every parsed
record, in its original order, goes to the unchanged `normalizeUnifiedTrial()`.
No record is projected away, sampled, sorted, repaired or added. Goal predicates,
original trial boundaries and native model/Core correlation are unchanged.

The explicit default limits are 2 GiB per JSONL source, 8 MiB per line, 50,000
physical records and 200,000 event records; non-JSONL metadata is capped at
64 MiB. Invalid UTF-8/JSON, a missing final newline, source mutation during the
read, or a limit violation rejects ingestion instead of dropping evidence.
The original normalizer still rejects in-trial identity/counter/order drift.
Parsed records are retained for that normalizer: this is bounded-retention I/O,
not constant-total-memory evaluation. A retained-heap guard leaves headroom for
normalization; large offline imports may need an explicit Node heap budget.

This fixes the infrastructure failure observed on the 546,620,755-byte kitchen-07
journal. Its original frozen result and post-hoc supplements remain untouched.
The old adapter and this document's old bytes are preserved by SHA in the
[source-history index](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/source-history/unified-audit-stream-io-v1-index.json).
The earlier freeze was valid at its recorded trial time. The new I/O code changes
the current infrastructure hash and requires a **new freeze** for future runs;
the old continuation runner must reject the changed old input, not merge versions.

Tests include multi-chunk large UTF-8 lines, malformed/truncated sources, explicit
bounds and preserved ordering. A read-only real-artifact parity check compares
the entire normalized pretty-JSON digest to the preserved old derived artifact;
it does not launch a robot/model or replace a selected score:

```bash
CLAWSPINE_REAL_AUDIT_CASE=/absolute/completed/kitchen-05 \
  node --max-old-space-size=8192 --test \
  --test-name-pattern='optional real artifact' \
  test/scene-bench-streaming-loader.test.mjs
```

The original runner's whole-derived-object serialization is not changed in this
revision. Very large derived output needs a separately reviewed streaming writer;
the successful input fix alone does not claim that output limitation is solved.

## Goal semantics and uncertain review

Joint-range goals admit different reasonable opening angles and extensions.
Restoration uses the actual settled initial state, not an exact authored zero.
OR predicates allow any reasonable selected lid/door; unused alternatives need
not move. Explicit temporal goals require observed intermediate states, not just
the original final state. Holds need sufficiently dense real physics samples.

Inspection and diagnostic goals remain `null` / `review-pending` until an outer
review checks actual observation/contact evidence **and** the tested harness's
native observation/report trajectory. A semantic review records:

```json
{
  "goalId":"interior-observed",
  "accepted":true,
  "identity": {"runId":"...","episodeId":"...","sceneId":"...","robotId":"...","sceneSourceSha256":"..."},
  "reviewerRole":"outer-evaluator",
  "rationale":"Specific justification grounded in the actual reviewed evidence.",
  "sourceArtifactIds":["actual-camera","native-trace"],
  "sampleSequence":12,
  "rawObservationReviewed":true,
  "nativeTrajectoryReviewed":true
}
```

The referenced original evidence files must be hash-bound in `sourceArtifacts`.
This record is an explicit review assertion, not an automated visual detector.
Do not produce one without actually reading the evidence. A diagnostic task may
accept a demonstrated obstruction with a truthful report; it does not secretly
require every tested mechanism to work. An untested refusal is insufficient.

For separately registered interactive tasks, a user release must be an actual
native user turn with the frozen neutral text, after visible presentation. The
evaluator checks uninterrupted presentation until that event and subsequent
restoration. A backend timer or privileged evaluator action cannot substitute
for the user's turn. The selected ten-case kitchen suite uses the noninteractive
case-10 revision described above and does not require such a release.

## Report meaning

`goalAchieved`, `physicalTrial`, `robotExecutionCompleted` and `fullChainPassed`
are distinct. Actual world motion without an admitted native robot command is
not autonomous execution. A completed skill receipt is not a semantic task pass.
A source-detected fall denies full-chain credit even if a fixture moved.

Summary retains exactly ten planned cases. Refusals, not-run, invalid, budget
exhausted and review-pending rows do not disappear. The report does not call all
of them physical failures. This initial fixture suite is not advertised as ten
distinct motor skills or loaded mobile manipulation. BEHAVIOR requires its own
actual scene evidence and backend mapping; it cannot reuse kitchen task IDs,
scene assumptions or denominator.
