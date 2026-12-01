# Historical designs and migration records

These documents explain earlier design decisions. They are not the current
installation or operating instructions. Start with [the current architecture](../migration/ARCHITECTURE.md)
and [getting started](../guides/getting-started.md).

- [DSH migration architecture](dsh-migration-architecture.md): original staged
  transport/HR design, preserved with its historical limitations.
- [Migration implementation snapshot, 2026-09-09](../migration/IMPLEMENTATION_STATUS.md).
- [Initial RSI runtime proposal](../migration/RSI_RUNTIME_PROPOSAL.md).
- [Thin RSI stage-one plan](../migration/THIN_RSI_STAGE1.md).
- [Earlier dedicated whole-body HR experiment](../demos/gpt6-whole-body.md).
- [Whole-runtime rollback guidance](../migration/ROLLBACK.md).

## Retired code

On 2026-09-14, `main` stopped shipping the old channel adapters, Python Agent core,
its Python ROS package metadata, standalone dashboard application, obsolete
launch/sync helpers and their implementation-specific tests. The previous tree is
preserved at Git commit `69afa15` and earlier history. Recover an exact file in a
separate checkout if needed; do not restore it as an implicit production fallback.

Current Python scene download/ROS probe helpers, TypeScript transport packages,
optional TypeScript HR compositions, real benchmark reports and G1 model assets
were retained. External sibling repositories and user run directories were not
deleted. This cleanup does not assert real-hardware safety qualification.
