# `@clawspine/platform-g1-dsh-ai-bundle`

Opt-in production LLM/VLM overlay for the in-process ClawSpine G1 DeepSeek
Harness composition. Apply it after `@clawspine/dsh-bundle` and
`@clawspine/platform-g1-dsh-bundle`. It replaces the dormant `llm-pi-ai`
configuration, the Web admission model, and the complete semantic model-role
array; it does not open Agents, grant robot principals, configure the Mission
Store, or choose shadow/watchdog mode. Those remain deployment-owned policy.

The checked-in deployment uses one OpenAI-compatible `dashscope-qwen` route
at `https://dashscope.aliyuncs.com/compatible-mode/v1`, with exact model id
`qwen3.6-27b`. Mission, Vision, Safeguard and Maintenance each bind their own
semantic role to this route. The provider key remains independent of the model
id, so a future deployment can switch the model without renaming its route.
DSH is pinned to `0.1.5-rc.2`; the plugin upgrade preserves these deployment
choices instead of restoring the older Token Plan or trusted-LAN routes.

Each semantic role also owns an explicit per-request output ceiling. Mission
reasoning is capped at 8,192 tokens, vision at 4,096, Maintenance at 2,048, and
the latency-sensitive Safeguard at 128. These Agent-owned limits override both
the Web selection and the provider model's much larger output capability.

The provider advertises text and image inputs, a 262,144-token context window
and a 32,768-token provider output ceiling. Per-role request limits above stay
authoritative. The model id is explicitly declared, so it does not depend on
whether the bundled pi-ai catalog already lists it. The endpoint must still
support the declared model and modalities.

The credentialed startup canary checks model discovery, generic tool calling,
and a correlated `safety_verdict`. It does not currently perform an image
request: schema/profile validation alone is not a live multimodal acceptance
test. Plugin compatibility tests use an isolated scripted provider and do not
send requests to DashScope.

The supported composition entry point is the main workspace launcher:

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
corepack pnpm@11.7.0 run dsh:isaac-ai -- --env office
```

It defaults to shadow mode. Adding `--enable-actuation` is an explicit safety
transition and is refused when the current deployment's Safety HR canary
exceeds 10,000 ms. This remote-model admission budget is distinct from the
1,000 ms local actuator watchdog; changing a provider never changes the
watchdog's command-loss timeout.

## Credential

No secret belongs in this package or any Cordis patch. The provider contains
only this reference:

```yaml
apiKeyEnv: QWEN_TOKEN_PLAN_CN_API_KEY
```

Supply it in the environment that launches DSH, through a CI/container secret,
or through the Harness credential service. That service can store the
same reference in `$DSH_HOME/.credentials.yaml`, which must remain mode `0600`:

```yaml
QWEN_TOKEN_PLAN_CN_API_KEY: <provider credential>
```

Resolution is per model request. A configured reference with no value fails
closed as `MISSING_CREDENTIAL`; DSH never falls through to an unrelated ambient
provider key.

## Composition boundary

Do not compose this bundle with
`@clawspine/platform-g1-dsh-validation-bundle`. The validation overlay and its
runtime intentionally enforce the credential-free
`clawspine-validation-offline/scripted-g1-v1` route. A production/AI profile
uses the main bundle, the G1 bundle, and this bundle, followed by a deployment
patch that fully configures `clawspine-platform-g1-dsh` and
`clawspine-mission-store-json`.

Cordis entries that target an existing row replace that row's whole `config`.
Consequently a later deployment patch that changes `clawspine-dsh-runtime`
must repeat the complete `modelRoles` array, including the separate
`maintenance` binding.

All semantic roles resolve the same credential reference. The profile never
copies its value into YAML, and a missing reference fails before network I/O.
