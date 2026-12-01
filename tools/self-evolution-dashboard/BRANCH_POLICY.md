# Active 72-hour experiment branch

User instruction (2026-09-19): use `vln-self-evo` for all remaining work in the
current navigation 72-hour experiment. Do not switch back to main/master, merge
into the main branch, or push changes as part of routine work. Revisit the main
branch only after this entire experiment has completed; elapsed deadline alone
is not proof that final reporting and cleanup are complete.

The standalone Evolution Dashboard is persisted as its own local Git repository
on this branch. The developer ClawSpine checkout and independent experiment
ClawSpine checkout also use `vln-self-evo`; their pre-existing dirty files are
preserved. Runtime database, raw results, dependencies and secrets stay outside
Git. SQLite state is backed up consistently under `state/backups/`.
