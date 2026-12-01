# @clawspine/hr-manipulation

Opt-in mobile-manipulation supervisor for the native DSH Agent loop. This
package does not implement a VLA, physical controller, robot platform, or
actuator publisher. Its tests use an explicitly labelled offline model and
fake Core tool; they are not a real VLA demonstration.

The Agent uses the deployment's text+image `vision` model role (DeepSeek in the
intended profile). Its exclusive typed dispatch entry is `manipulation_goal`.
That virtual entry is not an executable model tool. The model can read camera,
depth, pose and `read_manipulation_state`, or request one complete bounded
`execute_manipulation` episode. Native Web advisory turns are restricted to
those four read-only tools. There are no LLM-facing action-chunk or joint tools.

## Explicit deployment opt-in

No base bundle or existing six-Agent profile is changed. A manipulation profile
must separately:

1. Load this package and a compatible trusted backend.
2. Set `enableManipulation: true` on both `clawspine-dsh-domain-tools` and
   `clawspine-mission-agent`. The former registers `invoke_hr_manipulation`; the
   latter admits it into the Mission Agent's tool scope. Both default to false.
3. Open `hr-manipulation` explicitly in the platform Agent roster and establish
   its platform principal. Do not grant Mission or Web callers actuator access.
4. Register `read_manipulation_state` and `execute_manipulation` through the
   existing DSH tool-capability boundary. A missing backend fails closed; this
   package provides no fake or generic fallback.
5. Bind a supported text+image `vision` route. Configure an appropriate explicit
   proxy budget (for example `proxyTimeoutMs: 120000`) for the whole episode;
   the existing default remains 30000 ms and caller cancellation still applies.

Only explicit Supervisor/proxy ingress is installed. No new
`manipulation.requested` event-dispatch route or default-profile Agent is added.

## Trusted backend receipt

The backend provides the host-only `clawspineManipulationReceipts` service:

```ts
ctx.provide("clawspineManipulationReceipts", {
  get(parentHrRunId): Readonly<ManipulationExecutionReceipt> | undefined {
    return completedBackendReceipts.get(parentHrRunId);
  },
});
```

`ManipulationExecutionReceipt` and `ManipulationReceiptPort` are exported by
this package. `get()` is a synchronous, read-only snapshot lookup, not a model
tool. Never build or accept a receipt from model-provided arguments.

Receipt identity is deliberately explicit:

- `protocol`: `clawspine.manipulation-execution-receipt.v1`.
- `runId`: the **trusted parent HR invocation.runId**, obtained from host
  execution context. It is not an LLM argument and not a nested Core call ID.
- `robotId` and `sourceSessionId`: host-derived robot and stable
  `hr-manipulation` Session identity.
- `episodeId` and `physicalInvocationId`: separate backend episode/Core
  execution identifiers.
- `objectId`, `sourceId`, `destinationId`, and `state`: actual identified
  entities and measured final state, including object pose in its original
  frame, grasp/release, placement and robot-motion state.
- `policy`: provider, model, exact checkpoint SHA-256, controller, embodiment,
  and `executionMode: "live" | "test"`. Preserve `test` in all fixture evidence.
- `evidenceRef`: an opaque backend evidence reference; `completedAtMs`: epoch
  milliseconds.
- `verification`: `graspObserved`, `placementObserved`, `releaseObserved`,
  `robotStopped`, and `resourcesReleased` must all be true for completion.

The physical tool should return these safe receipt fields to the model. The
model copies them into `manipulation_complete`, adding a concise `reason`.
The terminal parser cross-checks all outcome fields against the trusted
receipt. Missing, foreign, mismatched, malformed or unverified completion is
rejected; model prose, predicted object motion, and closed fingers are not
completion evidence. Native terminal correlation and successful tool-result
settlement remain required. A cancelled run cannot later commit a receipt.

Before execution, `blocked` or `failed` can report null identifiers/provenance
and unknown state instead of inventing observations. These statuses never
claim physical success.

## Required backend guarantees

The backend—not this supervisor—owns one whole VLA episode spanning approach,
pick, carry and place. Reserve `chassis`, `arms`, and `hands` together; enforce
one episode per parent run and one actuator authority. Keep the controller's
1-second watchdog, bounded action-chunk horizons, finite/action/joint/workspace
validation, sensor freshness, and cancellation-to-stop behavior. Never let
the LLM change policy identity or deliver raw actuator chunks.

Publish completion only after observed grasp, destination placement and
release, physical stop, and resource release. Preserve independent measured
object/robot evidence and actual VLA request/checkpoint provenance. The backend
must validate target identity and approved task bounds; matching a terminal
receipt is not a substitute for safe execution or a hardware verification.

```sh
corepack pnpm@11.7.0 --filter @clawspine/hr-manipulation test
corepack pnpm@11.7.0 --filter @clawspine/hr-manipulation typecheck
```
