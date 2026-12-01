# @clawspine/dsh-ui

ClawSpine's native Host + Client plugin for DeepSeek Harness **0.1.5-rc.2**.
The browser uses the shipped Chat, Trajectory, and composer for every Mission
and HR Session, including its first message. Robots appear as robot entities
with Agent children outside the Workspaces tree. A resizable Dashboard can
stay beside the conversation, or open as a full-width Dashboard view.

## Native plugin settings

Settings → Plugins → Configurable includes **ClawSpine**. The Host registers
the genuine `clawspine` settings namespace; the browser contributes one public
`settings.plugin.item` card under the same key. The native Settings tab pairs
these two public registrations. No additional menu, account, or chat loop is
created. Saving changes updates the Host-owned persistent preferences through
the authenticated native connection; errors remain visible rather than being
silently treated as local browser preferences.

The card is collapsed by default, with the same full-row disclosure button,
chevron, unsaved-change badge and save-to-collapse behavior as DSH's own cards.
Closing and reopening it preserves staged edits. The pinned DSH version exports
the public slot contract but not its internal `PluginCard` component; ClawSpine
therefore owns this small card's markup and uses public theme tokens, never
private imports, upstream CSS hashes or DOM injection.

The card contains privileged scene access (off), individually selected robot
observations, simulation restart (on), asynchronous physics (off), three rendering
quality presets, full sensor logging (off) with RGB/depth selection, low-frequency
images (on, 30 seconds), and Dashboard depth (on). It explicitly distinguishes
observation settings from a code sandbox and scene resets from task success.
Dashboard depth changes apply immediately in this browser; other open browsers
refresh settings on focus or within 30 seconds. This does not remove old logs.

## Human simulation reset

The native robot Dashboard header includes **Reset simulation**, alongside
**Stop robot** and the stopped robot's **Resume robot** control. Reset calls the
existing authenticated native lifecycle endpoint, resets the entire owned
simulation (robot and scene objects), and starts a new attempt. DSH conversation,
code and prior evidence remain intact; old motion is never replayed. Python Low
Reflex registrations must be registered again after reset by the agent.

The button is present only when the Host declares a simulation lifecycle. The
human restart preference can disable it; a real or unknown environment never
gets a fabricated reset capability. Pending state, the actual failure reason and
completion are visible. Duplicate reset/resume clicks are suppressed, while Stop
remains available during reset; a newer Stop cannot be cleared by a late reply.
No agent prompt, extra permission dialog, alternate chat or dedicated HR is used.

Depth and 3D geometry are visible directly below the first/third-person camera
row, not hidden inside a closed diagnostics panel. Point clouds are measured
depth geometry: the producer projects calibrated camera-optical coordinates
to world coordinates using the measured camera pose. The viewer does not
reapply that transform. Without odometry permission a separately labelled
sensor-origin cloud can be shown; its optical axes are rotated for the Z-up
viewer, without inventing a world pose. Geometry payloads are exact XYZ float32
little-endian plus optional sensor RGB uint8. Slow fetches finish before taking
the latest queued frame, and decode/HTTP failures are visible in provenance.
Depth preview contrast uses the producer's measured positive-finite percentile
range, shown beside the capture metadata in metres (near white, far black).
This changes visualization only; the underlying metric depth is unchanged.

The 3D canvas never reprojects world XYZ or applies the latest robot pose to an
already projected frame. Per-exposure camera pose and intrinsics may accompany
the frame for provenance and sensor-facing initial framing. `Fit cloud` frames
the measured bounds; later telemetry does not undo a user's orbit/zoom. If a
cloud is optical/local rather than in the reported robot pose frame, world
robot/anchor/grid/trajectory overlays are hidden instead of being incorrectly
superimposed at the camera origin. Restoring a shared world frame restores the
normal overlays without resetting the user's layer selections.

`scripts/preview-measured-depth.mjs PROBE_DIRECTORY NEW_OUTPUT_DIRECTORY` offers
a bounded component-only check from the isolated settings/depth probe artifacts.
It mounts the repository React components in an owned blank Chrome profile,
uses opt-in CPU software WebGL, and saves one screenshot plus an inspection
receipt before closing its server/browser. It neither connects to DSH nor
issues robot/model calls and must not be reported as full native DSH acceptance.

## Native Agent interaction

The new DSH Session Controller owns Session lifecycle; `uiConversation` owns
target assembly; `ui-chat` owns the transcript. The plugin contributes the live
robot Dashboard as a real Conversation target only while the trusted Host
directory lists the exact current Session, then activates that robot target:

```ts
ctx.uiConversation.binding(sessionId).activate(robotDashboardTarget(robotId));
```

Merely activating an empty Chat does **not** change native shell activity.
The Dashboard target reports its genuine pre-chat robot content through the
public `ConversationViewDefinition.isActive` contract. This makes the stock
composer and header available for a blank robot Session
without a filesystem Workspace. It does not submit a warm-up turn, invent a
cwd, alter the Session journal, or render an alternate input. The previous
`conversation.composer` takeover and custom first-message textarea have been
removed. Native draft, image intake, Queue, Steer, Stop, pending interactions,
and submission deduplication remain owned by DSH throughout the conversation.
Native Trajectory remains the command ledger. Target registration is withdrawn
for coding/New Session selection and on unload, so unrelated blank Sessions
keep the normal workspace hero. A regression test loads the published native
Chat builder, `ConversationNodeAssembler`, and `conversationPhase` to exercise
empty Chat versus live Dashboard activity and withdrawal without fake events.

For a managed robot Session, the native composer's model control displays the
Host's `modelSelection` projection as a configuration-owned badge. It does not
offer a picker that would contradict the deployment's pinned YAML role. The
Host seeds and enforces that role, including first-image admission; ordinary
coding Sessions keep the normal model picker. The generic native preset header
cell is likewise replaced only for a managed Session by robot-Agent navigation,
so the header does not offer a second, misleading preset selector.

One shared, bounded long-poll Agent directory feeds navigation, native Chat
activation, and Dashboard ownership. A failed connection clears stale Agent
ownership and retries from a fresh snapshot; disposal aborts the request and
ignores late replies. The initial no-session state may select Mission Operator
once, but any existing or subsequent user selection wins.

Mission Operator is labeled **可执行任务**; idle HR/Mission planners are labeled
**空闲 · 咨询**; running Agents show **执行中 · 可插话**. These descriptions expose
the existing runtime policy: the operator submits a robot task, idle HR input
is advisory, and a running Agent accepts native user interjection under its
active runtime capability. The UI does not create execution authority.

## Embedded Dashboard

`[robot icon] G1 Robot` and its Agent children occupy the additive
`sidebar.footer.action` slot. Workspaces remain the native coding workspace
browser; robots are not disguised as folders. Mission Operator comes first,
followed by the planner, Safeguard and other HR. A header Agent picker switches
with public `ctx.sessions.open`, and the **Dashboard** shortcut lives in the native
`conversation.session.header.utilities` slot.

The alpha has a public docking sidebar. ClawSpine registers a normal page type
through `sidebarRightTabs.register` and its keyed `sidebar.right.pane.tab` body,
then uses `sidebarRight.openTab` to reveal it. It never takes over `rightbar`.
Dashboard, files, Tool details and other plugin pages coexist in native tabs;
the native sidebar owns resizing, pane splitting, floating, docking and its
fullscreen presentation. Its own `width`, `viewportWidth` and `canShow` contract
handles small windows. The obsolete rc1 blank-session layout patch is not used.

A Host-owned robot Session opens its Dashboard once by default. Explicitly
closing a Dashboard tab or collapsing the panel suppresses further automatic
opens across Agent switches; pressing **Dashboard** explicitly restores that
preference. Merely selecting another tab or switching Sessions is not a close.
Closing the Dashboard body closes only its own native tab, preserving other
pages. Native tab visibility controls telemetry polling and WebGL lifetime;
hidden tabs stop work while preserving their native navigation state. Plugin
unload closes only its own tracked occurrences. The full-width **Dashboard**
entry remains in `conversation.view` next to Chat and Trajectory.

The Dashboard preserves RGB/depth, pose, ROS health, Safety Supervisor, resource
locks, Invocation progress, Mission/HR state, and collapsible diagnostics. The
existing live G1 3D model, joint/IMU state, point cloud, semantic anchors and
fullscreen scene are retained. All presentation uses DSH theme tokens.
Container queries follow the actual panel width: narrow splits show two camera
tiles followed by full-width 3D, with stacked status cards; very small panels
stack the cameras too. Wide Dashboard views keep the three-column visual row.
Safety badges, long identifiers, and invocation progress wrap within their
cards instead of being clipped. The native divider still controls panel width.
Safety appears first among the state cards. Camera badges distinguish live,
stale, resynchronizing, untimed and absent frames; a transport failure shows
`DISCONNECTED` instead of a stale green `LIVE` indication. These are display
states only and never change execution authority.

## Optional exact Agent launch link

The pinned native Session Controller has no session URL route; it exposes the
public `sessions.open()` operation. ClawSpine accepts a **one-shot presentation
preference** in the URL fragment, without adding a router or accessing private
selection/browser storage:

```text
http://127.0.0.1:PORT/?existing-auth-query#clawspine-robot=g1-arena&clawspine-agent=mission-operator
```

Append this fragment to the launcher's existing authenticated URL; do not print
or record its authentication token. The fragment is not sent to the server.
Only a matching Host-attached Agent already in the native Session list is
eligible. The plugin waits for native list restoration, opens it only on a
fresh unselected page, and then the existing native split Dashboard opens.
Any restored/user-selected Session wins; the preference never switches an
active coding session, submits text, creates a Session, or grants robot authority.
Missing/malformed explicit targets never fall back to another robot. Without
the fragment, the existing fresh-page Mission Operator selection remains.

`withInitialAgentFragment()` in `client/initial-agent.ts` is the pure launcher
URL helper. It preserves existing authentication query parameters and validates
the exact robot/plugin identifiers. Subsequent fragment changes do not navigate
or re-trigger this bootstrap.

## Live telemetry and media

The Host subscribes to optional `clawspineTelemetry` and exposes bounded JSON
long-poll through DSH Connection RPC. High-rate state and camera frames never
enter a Harness Session. RGB/depth references are HTTP(S) or root-relative
URLs; inline `data:`/base64 payloads are rejected.

The Arena producer can additionally publish `kind: "third-person"` through the
same-origin media route. With that stream present, the primary dashboard row
shows **G1 head / Isaac scene** side by side. The existing depth and URDF
kinematic diagnostics remain available below; a URDF rendering is never labelled
as an Isaac camera. Named joint telemetry supports the actual 43-joint G1
articulation without projecting it into the legacy 29-joint controller.

Each measured frame can carry `capturedAtMs`, `simTimeS`, `episodeId`, `sequence`
and `cameraId`. The camera-pair badge says synchronized only when both frames
report exactly matching episode, sample, simulator clock and capture time. An
absent frame timestamp stays unreported rather than borrowing the newer
telemetry receipt timestamp. This badge concerns observation provenance only;
neither a live image nor a synchronized pair proves physical task completion.

Arena camera presentation is decode-driven, not telemetry-driven. Each camera
keeps one image fetch/decode in flight and only the latest pending source; a
faster telemetry stream cannot continually cancel its downloads. The Host URL
is fetched once with `no-store`, bounded bytes are decoded into a browser-owned
blob URL, and pixels plus their original timestamp/sequence are committed
together. There is no second no-store `<img>` request to the remote URL. Old
blob URLs are released on replacement/unmount. A failed refresh keeps the last
decoded frame with its old provenance and an explicit `LOAD-ERROR`; fresh
telemetry alone cannot relabel old pixels as a newer live frame.

An installed Host producer can register `ctx.clawspineMedia` and publish
immutable bytes or a bounded lazy reader:

```ts
const camera = ctx.clawspineMedia.registerProvider("g1-camera");
const rgb = camera.publish({
  robotId: "g1",
  kind: "rgb",
  mediaType: "image/jpeg",
  data: encodedFrame,
});
camera.renew(rgb.url);
```

Only the opaque, short-lived URL/MIME/length/expiry cross the telemetry boundary;
never a local path, AttachmentRef, storage id, or base64 image body. Media leases
default to 15 seconds (60-second hard limit), 128 entries, 16 MiB per image,
64 MiB total. Routes are GET/HEAD, verify length, and set `no-store`, MIME and
`nosniff`. Expiry, eviction, provider unload, and plugin disposal revoke URLs.
Renewal is provider-scoped and cannot resurrect an expired entry. Robot model
assets use the existing bounded allowlisted model registry.

DSH's new Connection transport handles its native browser authentication and
Host/Origin trust fence. The plugin's opaque media/model routes remain scoped
to loopback by default; non-loopback serving retains explicit deployment
acknowledgments for external auth and TLS. Historical Session images keep the
native session-authorized image path. A version-scoped `client-connection`
patch injects the optional HTTP carrier when registering a custom RPC channel:
alpha otherwise reads `webServer` from its carrier-neutral service scope and
fails Cordis dependency checks. Its RPC face also uses the public Cordis
`Service.tracker` contract to preserve the real caller across a service getter;
otherwise the getter's shadow scope defeats the child's injected carrier.
Native authentication and envelope handling are unchanged. Real Cordis and
isolated native WebServer regressions verify successful HTTP POST, unauthorized
401, carrier unload/reload and caller disposal.

## Replay and compatibility

Six Conversation definitions reconstruct durable terminal cards for
`safety_verdict`, `navigation_complete`, `hr_result`, `vision_observation`, and
`mission_commit`, plus `manipulation_complete`. Valid `block`, `emergency`, and `failed` domain results remain
failures even if the tool transport succeeded. Nested PTC/legacy Code Mode
rows stay in native Trajectory without producing premature terminal success.
Alpha `assistant/live-chunk` presentation and durable settlement stay entirely
in native Chat. A regression runs the published Assistant Definition and
Conversation assembler to prove streaming text settles into the same single
row while ClawSpine's terminal definitions leave those frames untouched.

All upstream ABI imports are isolated in
`@clawspine/dsh-runtime/compat/ui-host` and `compat/ui-client`. Historical
`compat/rc6*` subpaths remain import aliases; the tested implementation targets
0.1.5-rc.2. The facades map Session state to `api-session-controller`, Conversation
definitions to `ui-conversation`, Chat node declarations to `ui-chat`, and RPC
results to `client-connection`; removed `client-runtime` and `host-apiproxy`
packages are no longer used. Slot contributions are injection-owned and await
their declared seats. The Host waits for `connection` and `webServer`, so
non-Web profiles can leave the plugin dormant.

```sh
pnpm --filter @clawspine/dsh-ui verify
```

Compatibility is pinned while Harness is preview: DSH `0.1.5-rc.2`, Cordis
`4.0.2`, React 18, and Node 24 (`>=24 <25`).
