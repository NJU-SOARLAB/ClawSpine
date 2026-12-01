# Contributing

Read [AGENTS.md](AGENTS.md) and [the architecture](docs/migration/ARCHITECTURE.md)
before changing the runtime. Keep the harness thin: use native DSH lifecycle,
tools, trajectory and settings instead of adding parallel infrastructure.

## Setup and checks

Use Node 24 and the pinned package manager; simulator dependencies belong to the
sibling platform workspace and its prepared container, not host-side imports.

```bash
corepack pnpm@11.7.0 install --frozen-lockfile
corepack pnpm@11.7.0 check
```

Focused checks:

```bash
corepack pnpm@11.7.0 check:architecture
corepack pnpm@11.7.0 check:dsh
corepack pnpm@11.7.0 check:docs
corepack pnpm@11.7.0 security:secrets
corepack pnpm@11.7.0 --filter @clawspine/dsh-runtime test
corepack pnpm@11.7.0 --filter @clawspine/dsh-ui test
node --test test/rsi-launcher.test.mjs test/unified-sim-launcher.test.mjs
```

Do not commit credentials, model checkpoints, generated run workspaces, raw image
streams or full videos. Keep small representative figures with provenance and
store large evidence outside Git. Shared user state and other active experiments
are not disposable test fixtures.

## Change boundaries

- Keep DSH preview imports inside the runtime compatibility facade; pin and test
  a complete ABI cohort when upgrading.
- Platform code owns controller details. Core owns coordination and factual
  execution, not per-task semantic policy.
- A plugin should retain its native interaction and trace; do not hide a second
  model loop or hand-authored solution behind a robot tool.
- UI changes need component tests and a real browser check proportional to risk.
  State explicitly if physics or an actual model was not exercised.
- Add a guide or update the relevant reference and link it in `docs/README.md`.
  Preserve dated reports; never rewrite a failed result into a passing one.

## Experiments

The outer developer creates scenes, submits natural-language tasks and evaluates
results. The configured DSH model performs the robot task. Freeze inputs and code
for scored tests; code evolution is a separate explicitly declared protocol.
Record actual model ID, code/scene versions, permitted observations, time budget,
tool trajectory, physical feedback and cleanup status.

For concurrent work, each worker needs separate simulation state, credentials
references, ports, workspaces and receipts. Resource cleanup must target only
owned instances. Infrastructure readiness and task success are separate outcomes.

## Pull requests and reports

Explain the user-visible change, architectural boundary, tests actually run and
remaining unverified conditions. Include a redacted minimal reproduction for bugs.
For security-sensitive material, do not publish tokens or raw credential files;
rotate any exposed credential before discussing history cleanup.

The project-wide license grant is not yet present in this checkout. Package
metadata and third-party asset licenses are not a substitute for it; maintainers
must resolve licensing before representing a release as fully licensed open source.
