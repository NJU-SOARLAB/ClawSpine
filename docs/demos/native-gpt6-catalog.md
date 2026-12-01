# GPT-6 missing from the native model picker (2026-09-14)

This was a model-directory/cache bug, not lost credentials or a change to the
default GPT-6 model. The running `run.CvCCCT` host on port 8889 reported one
authenticated subscription account and a live catalog including `gpt-6-astra`,
the GPT-5.6 family, GPT-5.5 and Spark during read-only diagnosis. No generation,
session mutation or robot command was submitted.

## Cause

`dsh-plugin-subscriptions@0.9.0` caches discovery for five minutes. On an expired
cache, `listOwnModels()` requires a refresh and directly returns its static
GPT-5.1 catalog when the refresh fails. It ignores an existing `lastKnown()`
catalog. By contrast, capability resolution retains the last successful
discovery. Thus the selected model can remain GPT-6 while the picker lists only
GPT-5.1. Those three screenshot entries exactly match the plugin's fallback.

The native DSH model-picker client then retains the first returned catalog for
that connection generation. Reopening its menu is not a refresh; connection,
adapter, settings or credential events refresh it. The exact transient upstream
failure which produced the screenshot was not retained in the inspected log;
the defective fallback is reproduced in isolated tests.

The [official Codex model-list contract](https://learn.chatgpt.com/zh-Hans/docs/app-server)
also distinguishes available catalog entries and their capabilities. Neither a
configured model string nor an old built-in list proves current entitlement.

## Thin repair

`scripts/ai/subscription-catalog-patch.mjs` applies one narrowly matched fix to
the pinned subscription package's bundled and module builds, after installation
in a new owned DSH profile and before DSH starts:

1. Preserve upstream cancellation and invalid/missing-credential handling.
2. For a transient refresh failure, use the last successfully discovered catalog
   if one exists, with a warning that the catalog is stale.
3. With no known catalog, preserve upstream static fallback. A successful future
   refresh remains authoritative, including removal of a previously listed model.

The patch authors no model IDs, overrides no entitlement, and changes neither
native DSH UI nor the selected model. Configuring `models.codex` instead would
disable discovery, so that workaround is not used. The upstream package version
and source anchors are checked; linked shared package directories are rejected.
Atomic writes avoid altering package-manager hardlinks; `run.json` records the
patch ID and before/after hashes. Remove the compatibility patch when upgrading
to an upstream version containing the equivalent fix.

## Verification and current-user action

The real installed 0.9.0 adapter **and actual bundled entry** were copied to a
disposable test directory and tested with mocked tokens and network. Tests cover
stale-cache failure, future replacement/removal, cold fallback, cancellation,
logout, double-401 cache invalidation, patch identity/idempotence and source shape.
Fixtures are removed afterward; no credentials or live provider requests are used
by these regression tests. Related launcher/provider tests passed (41 tests).

The running user instance was not patched or restarted. Its public
`session/modelCatalog` already returned GPT-6 during diagnosis, so **refresh the
8889 browser page once** to discard the stale client list. No re-login or Isaac
restart is required for that immediate recovery. New launcher instances apply the
durable fix automatically (including `--skip-build` launches, because it is an
installation step). No new full DSH/GPU launch or LLM task was performed here.
