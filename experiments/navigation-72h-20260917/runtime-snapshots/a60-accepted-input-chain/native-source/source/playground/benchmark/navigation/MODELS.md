# Native DSH model composition and admission

`model-profile.mjs` builds one private instance profile for either
`qwen3.8-flash` or `deepseek-v4.1-flash`. Both use provider route
`bailian-token-plan`, the OpenAI-compatible Token Plan endpoint, and
`BAILIAN_TOKEN_KEY`. Each profile declares **one selectable model** and sets that
same route as the native agent default. Native subagents inherit the parent model;
model-selectable subagent delegation remains the upstream disabled default.
The memory plugin's `instance_model` must match the selected model. There is no
Qwen4B language service and no different model acting as an unrecorded helper.

Common B0 generation settings are temperature 0, thinking disabled, max output
8192 tokens, effective tool choice auto. The pinned `llm-pi-ai` adapter emits
`enable_thinking: false` through its supported `thinkingFormat: qwen` compatibility
mapping for **both** gateway models. Its request does not emit `tool_choice`; the
OpenAI-compatible default is auto. This absence and effective value are recorded
separately, rather than claiming an explicit wire field. The reasoning descriptor
declares the boolean capability needed by pi-ai to emit explicit false; the
configured and selected native effort is always off, and no `reasoning_effort`
field is sent. Context capacity is conservatively configured to 262144 tokens.

`generation-settings.mjs` uses the documented native `agent/request` waterfall,
before request-header freezing. It adds sampling scalars to the durable request
header; it does not edit messages or implement an agent loop. Its optional audit
records only provider/model/effort/temperature/maxTokens, session and step IDs.
Session title LLM calls and upstream telemetry export are disabled for this
benchmark; deterministic title fallback stays available.

## Composition

```js
import { writeNavigationProfile } from './model-profile.mjs';
const profile = writeNavigationProfile({
  directory: '/private/worker/profile',
  model: 'qwen3.8-flash',
  auditPath: '/private/worker/request-config.jsonl',
  memoryConfig: {
    instance_model: 'qwen3.8-flash',
    instance_id: 'worker-01', episode_id: 'episode-01',
    state_dir: '/private/worker/memory',
    sidecarPath: '/private/runtime/memory/sidecar.py',
    enable_thinking: false,
    env: { CLAWSPINE_EMBEDDING_API_KEY_FILE: '/private/embedding-api-key' },
  },
});
// Add profile.launcherArgs to the generic scene/controller/runtime launcher args.
```

The generic launcher now accepts `--native-extra-patch`, `--instructions-file`
and repeatable `--dsh-credential-env ENV_NAME`. These are generic composition
inputs, not scene or model identity gates. Extra patch and prompt are copied into
the private run/workspace before launch and their SHA-256s enter the launch
manifest. The profile disables provider-home inheritance. Explicit credential
selection replaces implicit provider environment inheritance for the final DSH
child; only `BAILIAN_TOKEN_KEY` is admitted. Build commands and simulator processes
retain the scrubbed environment and do not receive this key. Pass key **names**,
never values, in command arguments or YAML.

Each profile writes private native settings: privilegedInfo false,
thirdPerson false, allowSimulationRestart false, **asyncSimulation true**. G1's
existing `background_physics_enabled` path calls `advance_background()` while
idle or awaiting policy, so the selected standing controller continues during
cloud latency. The code path and settings tests establish configuration support;
actual balance, elapsed physics, stop/release and resource behavior still require
the admitted GPU simulator test. Kinematic Habitat has a separate backend.

## Real native admission completed

The run's `reports/native-model-admission.json` points to the exact receipts.
For each main model, two bounded CPU tests ran through native
`session/create → session/selectModel → session/prompt`:

1. The model called `read_smoke_card` and `sum_fixture_numbers`. A native image
   attachment carried a real 224×224 synthetic red PNG into the next provider
   request. Both models answered red and 14. Each used two provider requests.
2. The model created one real native `subagent` and waited for its fixed public
   reply. Parent and child had distinct native session IDs. Each used three
   provider requests; every parent/child request and returned provider identity
   preserved the instance's model, temperature 0 and thinking false.

A transparent loopback recorder forwarded the **actual** request and streaming
response to Token Plan. It recorded only redacted request metadata, response
model, status and provider usage. It did not supply model answers, tools or agent
decisions. These tests used no robot, simulator, GPU or private scene data and
therefore are infrastructure admission, **not navigation successes**.

Ten provider requests consumed 166191 observed tokens across both admission
types. They are individually recorded once in
`results/events/native-provider-smoke.jsonl` under role `native_provider_probe`,
phase `preflight`. Cost is unknown rather than inferred from the custom adapter's
zero-price catalog placeholder. Input usage already includes cache/image subsets;
those are not added twice.

The shipped native standard preset contributes roughly **16k input tokens before
the navigation prompt**. Prompt-length evaluation must include native sections,
tool definitions, skills, memory context and all calls; B0.md alone is not the
total. This is a concrete later compression target after a frozen baseline.

## Reproduce safely

Use a new output directory to preserve earlier receipts. The invoking environment
must contain BAILIAN_TOKEN_KEY; do not print it. Node must be v24. The script keeps
each model's execution bounded to three minutes after bootstrap.

```sh
node playground/benchmark/navigation/native-model-smoke.mjs /private/new-smoke
node playground/benchmark/navigation/native-model-smoke.mjs /private/new-child-smoke all inheritance
node --test playground/benchmark/navigation/test/model-profile.test.mjs test/rsi-launcher.test.mjs test/unified-sim-launcher.test.mjs
python3 playground/tools/vla_isaac/docker/test_simulation_settings.py
```

The smoke tools are public fixtures loaded only by this script. Formal profiles
do not include them. The script uses the existing authenticated native DSH client,
captures exact selected and returned identities, cancels failed sessions and
terminates its own DSH process group. All CPU-native smoke processes were stopped
after their receipts were written.

Remaining gates: actual observation adapters, prefix-memory closure, GPU
renderer/physics/controller admission, full frozen prompt/tool exposure, private
evaluator separation, physical stop/release and scored navigation tasks. These
profiles must be included in a candidate's immutable source manifest before any
scored trial; changing an admitted profile requires a new candidate/trial.
