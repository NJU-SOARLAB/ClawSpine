# @clawspine/dsh-bundle

Installable DeepSeek Harness bundle for ClawSpine. On top of the profile's
`@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app` layers, it contributes
explicit Cordis rows for the runtime, safeguard, maintenance,
navigation/vision-observer, and mission
Agent packages, the separately scoped Mission Operator, plus the dual-face
Robot View UI. They are ordinary rows: a deployment profile can disable,
replace, or omit each one independently. The bundle deliberately does not
install external agent hosts or Spatial RAG.

The host-neutral Protocol v2 adapter row is installed after the Agent
specifications and before the UI, but is disabled by default. This avoids
registering its remote semantic tools in an in-process platform profile and
makes Stage 3 ownership an explicit deployment choice. A remote deployment
enables the row, keeps or replaces the loopback endpoint
`ws://127.0.0.1:9090/ws`, adds each fixed `clientId`/expected `principalId`
mapping, and refers to its bearer credential through `tokenEnv`; credentials
are never embedded in this patch. Its safety defaults use the platform G1
RobotProfile's full ROS topic keys; another platform must explicitly replace
`topicFreshnessMs` and, only when wire keys differ, `topicHealthAliases`.

The bundle also installs `@clawspine/dsh-domain-tools` as a disabled row. It
owns the same Mission/HR semantic tool names as the remote adapter, so a profile
must enable exactly one provider. The G1 in-process overlay enables domain
tools while keeping the remote adapter disabled; a remote Stage 3 profile does
the inverse. The domain row itself has no WebSocket or physical handler.

The `@clawspine/mission-operator` row is also disabled by default. Unlike the
advisory `mission-agent` Web chat, this separate operator Agent may translate
an explicit Web command into one `submit_mission` call. That tool has no
physical route and delegates to the durable in-process domain dispatcher;
robot identity, principal, Session, deadline, command ID, and a fresh UUIDv4
run ID are server-derived. Its schema exposes only the objective and optional
context, and its one-shot Tool Guard permits at most one submission per native
Web turn; client replay keys and sibling submissions fail closed. A G1
deployment must explicitly enable the row and open both `mission-operator` and
`mission-agent`. Missing domain, store, or target services fail closed.

The bundle installs `@clawspine/mission-store-json` before both tool-provider
rows, but leaves its `path` unset. In that state it provides no service and
writes nothing. A deployment that adds a `mission-agent` Protocol v2
connection must first configure an absolute, deployment-owned snapshot path;
adapter composition fails fast with `MISSION_STORE_UNAVAILABLE` when the
durable authority is absent. The provider uses checksummed atomic snapshots,
restart replay, optimistic revision checks, and no production in-memory
fallback.

```yaml
- id: clawspine-mission-store-json
  config:
    path: /absolute/deployment-owned/path/missions.json
```

The UI Host row requires the Harness `connection` and `webServer` services. It
therefore activates in web profiles and remains a harmless waiting Cordis fiber
in headless profiles; the optional telemetry adapter may appear or unload
later. Trusted camera/depth providers use its `clawspineMedia` service to turn
bytes or a lazy reader into a short-lived opaque root-relative URL. The default
loopback bind is accepted; a non-loopback profile must explicitly attest both
external authentication and TLS termination in the UI row or media route
activation fails closed.

The initial patch leaves `modelRoles` empty. A deployment binds the semantic
roles it uses (`reasoning`, `maintenance`, `vision`, `fast-safety`, and
external-only `embedding`) to exact provider/model routes in a later profile patch, or
registers them from a deployment plugin. Starting an agent without a binding
fails closed; vision also fails before creation unless the adapter declares
both text and image input.

The `@deepseek-ai/dsh-llm-pi-ai` row is restated with `providers: {}`. It is a
provider-neutral adapter seam and registers no route while empty. The Web API
gateway requires the `agent-default-model` service, so that service remains
mounted with the reserved, deliberately unresolvable
`clawspine-unconfigured/clawspine-unconfigured` selection. It is not an LLM
route. Programmatic typed dispatch remains fail-closed on the Agent's explicit
`modelRole`; however, DSH validates the Web composer's current selection
before Agent-scoped request hooks can restore that locked role. A deployment
that enables native Web input must therefore point `agent-default-model` at an
installed route as an admission prerequisite. The runtime still overwrites
provider/model on every actual managed-Agent request, so this does not replace
per-role bindings. The DeepSeek LLM/search provider, anonymous HTTP-fetch
provider and host Web tool row are disabled. The provider-neutral `web`
registry remains mounted with empty configuration so native standard coding
presets can compose their own tools; using a Web tool without an installed
provider returns the native unavailable-provider error. A deployment may explicitly
replace or re-enable them in its user patch. This bundle contains no active
default model route, endpoint, or credential; profiles must bind every
`modelRole` explicitly.

```sh
corepack pnpm@11.7.0 run dsh:bootstrap
corepack pnpm@11.7.0 run dsh -- --dump-config
```

The repository bootstrap keeps the official Web layer between base and this
bundle, installs this local bundle and the local packages its rows load, and
leaves the profile's `cordis.patch.yml` and user bundle layers untouched. It
checks the installed Harness version against the workspace pin and refreshes
local plugin links on upgrades. The launcher-owned `.clawspine-bootstrap.json`
records only the accepted DSH version; it contains no provider configuration.
Repeated bootstraps validate composition without reinstalling unchanged links.
An explicitly installed, incompatible DSH package inside a user profile is
reported with an update command; bootstrap never silently rewrites that user
dependency. The official launcher refreshes its own shared module fallback.
Version-scoped DSH fixes tracked in `pnpm-workspace.yaml` are also linked into
each profile through `dsh plugin add`, using the workspace's pnpm-patched
installation. Bootstrap records patch hashes and owned link targets, refreshes
them when a patch changes, and retires only its own exact links when the patch
is removed. It leaves user patch files and native-build policy intact. This
currently carries the narrow native-history fix for already attached Agents
without a code workspace, plus the native layout fix that honors an explicit
split for a selected Session before its first turn. Cold workspace-less
sessions remain inaccessible, and neither fix fabricates messages or a cwd.
The pinned pnpm `11.7.0` shim stays first on PATH because DSH delegates plugin
management to a `pnpm` child process.

Compatibility is intentionally exact while Harness is in developer preview:
DeepSeek Harness `0.1.5-rc.2`, Cordis `4.0.2`, and Node 24 (`>=24 <25`).

The Web URL printed by this DSH release includes a process login token. Open
that complete URL: DSH exchanges it for an HttpOnly browser cookie and redirects
to the clean root. A fresh browser or an unauthenticated `curl /` receives 401.
The validation launcher uses the same exchange for readiness and media probes;
its Node helper keeps cookies in memory and never forwards them across origins.
