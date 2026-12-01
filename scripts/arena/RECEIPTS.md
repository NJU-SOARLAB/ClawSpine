# Read-only mobile-manipulation receipt

`read-manipulation-receipt.mjs` inspects the official native Session v3 storage
with read-only handles. It never creates a Session, calls a model, appends an
event, or executes a robot tool. It shares the navigation reader's validated
native event primitives; the navigation reader and its existing tests remain
unchanged in behavior.

```js
import { readManipulationReceipt } from './read-manipulation-receipt.mjs';

const receipt = await readManipulationReceipt({
  dshHome: '/absolute/isolated/dsh-home',
  robotId: 'g1-arena',
  missionRunId: 'the-actual-submit_mission-result-id',
  expectedUserText: 'The exact predeclared natural-language instruction',
  expectedGoal: {
    taskId: 'arena-task-01', objectId: 'brown_box',
    sourceId: 'the-actual-scene-source', destinationId: 'blue_sorting_bin',
  },
  expectedEpisodeId: 'the-actual-admitted-episode-id', // recommended independent binding
  expectedProvider: 'deepseek-official',
  expectedModel: 'deepseek-flash',
});
```

The CLI accepts `--dsh-home`, `--robot-id`, `--mission-run-id`,
`--expected-user-text`, `--goal-file`, optional `--expected-episode-id`,
`--expected-provider` and `--expected-model`. The goal file contains the exact
four-field goal object, not the whole suite manifest. Output is bounded,
selected JSON evidence; request headers, credentials, system prompts and raw
attachment identifiers are not copied. The expected user instruction and
submitted objective are intentionally retained as task evidence.

The strict chain is:

```text
exact native user/message
  → model-sourced Mission Operator submit_mission (one fresh submission)
  → exact Mission invocation and current measured scene goal catalog
  → Mission Safeguard allow, then invoke_hr_manipulation
  → exact HR invocation, measured scene read and actual camera attachment
  → subsequent model decision and one execute_manipulation
  → asynchronous Safeguard review of the same Core intent/resources
  → canonical physical receipt with all five verification flags
  → byte-value-equal manipulation_complete fields
  → matching proxy result, completed mission_commit and submit result
```

Every decision/tool is linked to native model response and effective request
provider/model records. Empty streams, scripted/offline provider overrides,
wrong task/user/episode, replay, missing image input, hidden physical retries,
unreleased resources, metadata/proxy mismatch and incomplete safety evidence
fail closed. The public reader requires the official DeepSeek provider label
and a DeepSeek model; it cannot relabel the offline validation adapter as live.

A model may correct a rejected `invoke_hr_manipulation` argument shape before
any HR dispatch. The reader preserves those native failed calls separately in
`rejectedProxyCalls` (call/result sequences, validation code and argument hash),
requires a known argument-validation failure and an actually invalid shape,
and verifies that no matching HR invocation exists. Exactly one invocation-bound
HR delegation and exactly one physical `execute_manipulation` remain required.
An HR/physical failure, a second real dispatch, or a correction after actual
delegation is not relabelled as harmless validation.

`user.ingress` is deliberately `not-recorded`: native `source.kind=user` does
**not** distinguish a browser submission from the supported public native API.
Join the separate submission and real-window recording evidence before making
a browser-interaction claim. Similarly, native request/response provenance is
not an independent provider-side HTTP delivery audit. Image input evidence
records that a native image attachment preceded the model's action decision,
not an independent assertion about provider-side image decoding.

The canonical receipt attests the Host's observed grasp, placement, release,
stop and post-Core resource release. The final ten-task scorer must additionally
join the exact backend admission/episode IDs, actual VLA query records, strict
per-physics contact/transport witness replay and all three real video views.
This reader does not manufacture `transportVerified`, `actualVlaQueries` or
video-completeness flags from prose or terminal success alone. Failure/partial
attempts remain in the suite's fixed denominator even when no passing receipt
can be extracted.

```bash
node --test test/manipulation-receipt.test.mjs test/live-mission-receipt.test.mjs
```
