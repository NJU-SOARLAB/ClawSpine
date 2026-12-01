# Native DSH provider inheritance

The native launcher keeps `codex/gpt-6-astra` as its initial model, but no longer
disables DSH's standard DeepSeek chat/search adapters. The ordinary Models UI can
select/configure DeepSeek and the existing pi-ai routes without introducing a
ClawSpine provider service or a separate conversation implementation.

## Source and precedence

`launch_dsh_rsi.mjs` and `launch_dsh_sim.mjs` inherit provider data before replacing
`DSH_HOME` with their isolated run home. Source order is:

1. `--provider-dsh-home PATH`.
2. The invoking process's non-empty `DSH_HOME`.
3. Native DSH default `~/.dsh` (including native `~` expansion).

The currently pinned DSH `0.1.5-alpha.1` provides the storage/credentials logic:

- `<source>/settings.yaml`: seed only `llm-deepseek`, `llm-pi-ai`, and
  `web-search-deepseek`. No robot permissions, workspace list, default-model
  selection, session state or Web authentication is imported.
- `<source>/profiles/web/cordis.patch.yml`: inherit literal configuration for
  those same standard native provider plugins, below settings.yaml. This is the
  source **Web profile**, not an arbitrary selected CLI profile or bundle
  dependency closure. Custom provider routes inside `llm-pi-ai.providers` work;
  unrelated/custom executable provider plugins are not automatically installed.
  A profile containing `!!js` or unsupported tags is skipped with a launch warning;
  it is never executed just to extract configuration. Put reusable provider facts
  in DSH's native Models/settings.yaml when using such a profile.
- The native `credentials` plugin points directly to
  `<source>/.credentials.yaml`. DSH's own version-1 reference/record parser,
  cross-process writer lock, file watching and credential refresh remain
  authoritative. Managed credentials and OAuth records are **not copied**.
  A key saved through the Models UI updates that common store for later runs.
  The existing subscription plugin's separate login store behavior is unchanged.

Credential priority remains DSH-native:

`explicit process provider environment > managed credentials > invocation project .env > inherited user .env`

Recognized standard provider variables plus `apiKeyEnv` references in the inherited
provider settings are forwarded **only to the final DSH child**, never build or
Docker commands. Unknown unrelated tokens/passwords are not forwarded. Native
base-URL variables such as `DEEPSEEK_BASE_URL` are included. Only corresponding
provider variables from the source `.env` become the private run home's `.env`;
it is parsed as data, never sourced as shell code. The earlier ClawSpine
`~/.config/clawspine/deepseek.env` (or its existing environment override) remains
a last user-env fallback when there is no explicit process/source-dotenv key.

Source literal `apiKey` fields are converted into credential references, with the
value in the private fallback environment file, not the Cordis overlay or config
dump. New seed/environment files are mode `0600`. Provider settings are a
**run-local startup snapshot**, not a bidirectional settings sync: changes to
models/endpoints in one run stay there unless also saved in the source settings.
Existing target settings and `.env` files are never overwritten.

`--no-inherit-providers` disables source-home settings/credentials/dotenv and the
legacy fallback. Explicit process provider environment variables still work.
This switch does not change the separately selected subscription login store.

## Verification (2026-09-14)

`node --test test/provider-inheritance.test.mjs` covers source resolution,
allowlisted configuration, explicit/custom provider variables, literal-profile
merge and inline-key extraction, user-env priority, preservation/opt-out,
non-execution of profile expressions, secret-free diagnostics, the actual pinned
native credential service and actual `dsh --dump-config` composition. Dummy
canaries verify that keys are absent from the config dump/summary. No supplier
request is made.

An additional read-only local smoke at `2026-09-14T06:25:33Z` resolved the real
DeepSeek credential using the installed native service and this host's source
`/home/user/.dsh`. The selected source was `env`, and a boolean equality check
confirmed the inherited process credential. No value was printed by that smoke;
no model request, GPU instance or Web process was started. Its private temporary
target and all test fixtures were removed. No source/config file in this change
contains the real credential. The existing user service on port 8889 was untouched.

This proves configuration propagation and native resolution, **not** the key's
vendor-side validity, billing entitlement or a successful LLM generation. Those
require the user's next normal DSH request; no paid test was added here.
