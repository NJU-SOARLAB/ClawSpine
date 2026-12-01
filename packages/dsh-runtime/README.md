# @clawspine/dsh-runtime

## Current native entry

New experiments load `@clawspine/dsh-runtime/native`: ordinary DSH sessions,
robot tools, human rules and loadable modules, with no required HR supervisor.
See the [canonical architecture](../../docs/migration/ARCHITECTURE.md) and
[native quick start](../../docs/guides/getting-started.md).

The Agent composition contracts below describe the **optional** TypeScript
Mission/HR profile, not an additional loop required by the native entry.

## Optional agent composition and shared ABI

Native Cordis runtime that hosts ClawSpine agent plugins on DeepSeek Harness.
It composes and drives the public DSH Agent API; it does not implement an agent
loop of its own.

The package isolates the preview ABI in `src/compat`, exposed through
`@clawspine/dsh-runtime/compat`, `/compat/agent-loop`, `/compat/ui-host`, and
`/compat/ui-client`. Its peer versions are exact: DSH `0.1.5-rc.2`,
Cordis `4.0.2`, and Node 24 (`>=24 <25`). `DSH_COMPATIBILITY` reports the tested
contract; the historical `rc6` facade names and `DSH_RC6_COMPATIBILITY` export
remain compatibility aliases, not support for the old upstream runtime.
Upgrade the facades and their contract tests together.

This version also requires the tracked Session Controller history patch in
`patches/dsh-api-session-controller@0.1.5-rc.2.patch`, applied through the package
manager in development and isolated profiles. Upstream otherwise lists and
prompts live workspace-less robot Agents while rejecting their native
Chat/Trajectory history. The patch permits that already-live identity and
preserves cold-session and subagent ownership checks; see `patches/README.md`.

## Runtime contracts

- `DshAgentPluginSpec` extends the data-only `@clawspine/core`
  `AgentPluginSpec` with `modelRole`, `terminalResult`, Web interaction policy,
  and unpublished DSH `setup(agentCtx, agent)` composition. The explicit Agent
  parameter replaces the retired `agentCtx.agent` association. An advisory Agent may declare
  `webAdvisoryToolAllowlist`, an exact validated subset of its ordinary tool
  scope. At Agent publication, each name must resolve to the exact DSH
  definition atomically registered by its owning provider through
  `clawspineDsh.registerTool()`, with Core classification `read` and no
  exclusive resources. A raw registration, scoped shadow, unsafe alias, or
  Agent-authored metadata cannot bless a tool. Only those root tools can run
  from an idle browser-authored turn; update, proxy, actuator, emergency,
  terminal, nested Code Mode, and untyped plugin/system turns remain
  fail-closed.
- `AgentSupervisor` owns stable `robotId + pluginId` Agent handles and exposes
  strict `create`/`resume` plus deployment-default `restore-or-create`,
  `followup`, `steer`, `inject`, `cancel`, and `whenIdle` operations. The
  combined mode first queries the native persistence service's `stat()` for
  that exact stable id. Only its typed `undefined` result selects creation;
  an existing snapshot selects resume. Storage, corruption, and composition
  errors propagate without fallback. This contract does not depend on Error
  constructor identity, which changes when native ROS profiles load packages
  through distinct `--preserve-symlinks` paths. Empty robot sessions use
  the native `sessions.flush(session)` durability checkpoint and role-selection
  metadata, so restart preserves their identity without a synthetic model turn,
  initial message, or code workspace. The native loop owns the alpha
  persistence write handle; ClawSpine never competes for that ownership.
- Resume validates the durable session's `agentPreset` before publication, so
  history cannot be reopened under a different prompt/tool composition.
- `dispatch()` consumes a core `Invocation`, correlates a typed terminal tool by
  `runId`, and returns a core `ExecutionResult`. Duplicate, late, timed-out, and
  conflicting results fail closed. Its per-Agent FIFO has a configurable
  `dispatchQueueCapacity` (default 8 waiting requests); queue deadlines and caller
  cancellation settle without waiting for the active run. A departing waiter
  cannot let later work overtake the still-running invocation.
- Typed dispatch authority is a process-local, one-shot capability attached to
  the exact native inbox message object. A copied JSON envelope, forged plugin
  source, or matching `runId` on a replacement turn signal cannot claim it.
- Each event subscription has its own `BoundedEventQueue`; progress events
  coalesce and critical events follow the core queue policy.
- Built-in model roles are `reasoning`, `maintenance`, `vision`, `fast-safety`,
  and external-only `embedding`. `vision` requires text+image at resolution time;
  `embedding` cannot create a conversational Agent. Native `installModelSelection`
  keeps the selected role consistent between prompt assembly and request
  routing, including resumed sessions; deployment output caps and model roles
  stay locked when the global Web model selector changes. A real native
  `model/selection` event seeds each opened role's route before the first
  native Web prompt/image admission. It is idempotent across restarts and does
  not change the default model for coding Agents. An explicit later native
  model-selection API call can still change admission hints, but cannot
  override the role's actual provider/model/tool authority.
- Robot tool scopes declare native presentation with the public
  `tools.presentAs("native")`; changing a coding Agent's PTC default cannot
  hide their terminal tools or make robot execution depend on `run_code`.
  Ordinary Agents retain the Host's chosen presentation.
- System prompts use the public persona prefix/suffix section constants and
  alpha's real `system/message` history. Assistant live frames come from
  `agent/assistant-stream`; their exact timed chunks are embedded in the final
  `assistant/message` or `assistant/attempt` event. The Session format is V3.
  Historical released logs are migrated by the native JSONL provider into an
  immutable successor generation; ClawSpine does not rewrite old files itself.

Agent packages declaration-merge `TerminalResultMap` to retain their literal
terminal result type. All successful values still cross the DSH lossless-JSON
and JSON-Schema boundaries before commit.

The offline integration suite mounts the public Agent Loop, Session Projection
registry, JSONL persistence, LLM registry, tool runtime, and ClawSpine runtime
together. It proves actual conversation before/after process-context restart,
empty-session resume, preset mismatch rejection, model-role consistency, and a
three-step offline-model turn: ordinary tool, invalid structured terminal
attempt, self-correction, then correlated terminal commit. Native Web Stop
revokes typed authority, including when pending work is preserved. Supervisor
tests cover bounded dispatch, waiting deadlines, cancellation without FIFO
overtaking, and image-modality preflight. Session readers use the public
immutable `snapshotEvents()` API rather than the removed `session.events` array.
The real native Session Controller fixture additionally verifies first-message
image admission, live blank and completed-turn history, event following,
attachment reads, and rejection of cold workspace-less or misaddressed
subagent history. Opted-in Controller live stream chunks are checked against
their durable embedded-stream replay, and repeated native prompt request IDs
must acknowledge the original submission without another model turn.
The symlink regression compiles the current source into a disposable flattened
dependency graph, deliberately loads two distinct native Error constructors,
then creates and resumes the same JSONL Session in separate Node processes
with the production symlink flags.
