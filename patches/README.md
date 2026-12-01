# Tracked upstream compatibility patches

`dsh-api-session-controller@0.2.2-rc.5.patch` applies only to the published
`@deepseek-ai/dsh-api-session-controller` version `0.2.2-rc.5`. Patches for
earlier pins remain in Git history; never apply a patch to a different version.
Upstream source:
`packages/api/session-controller/src/history.ts`, `SessionHistoryController.sourceFor`;
the npm artifact bundles it into `lib/index.js`.

The upstream Session list and prompt APIs admit attached Agents without a
filesystem workspace, but history page/follow unconditionally reject the same
Agents when `header.cwd` is absent. Robot Agents consequently execute a native
prompt while Chat and Trajectory report `session/not-found`.

The patch admits history for an already-live Agent. It neither fabricates a
`cwd` nor grants file access, resumes a cold Session, changes the stored log,
or removes the subsequent ordinary/subagent address validation. A cold
workspace-less Session remains inaccessible until its owning runtime resumes
its correctly composed Agent. This compatibility correction must be installed
through package-manager patch metadata in both workspaces and isolated DSH
profiles; editing a local `node_modules` copy is not deployment support.

Regression coverage is in `packages/dsh-runtime/test/native-session-controller.test.ts`.
Re-evaluate/remove this patch when upgrading to an upstream release that
accepts live workspace-less Sessions consistently. The published `0.2.2-rc.5`
artifact retains the same unconditional history check, so this patch is retained
after rechecking the release on 2026-11-19.

`dsh-client-connection@0.2.2-rc.5.patch` corrects the custom RPC route
ownership. The carrier-neutral Connection plugin no longer requires WebServer,
but its RPC getter captured a shadow Context and attempted direct WebServer
access. The patch uses Cordis's public `Service.tracker` caller binding and
declared optional carrier injection. Native authentication and envelopes remain
unchanged. The published rc.5 artifact still has both defects; the patch was
rechecked against that exact artifact. Actual WebServer tests exercise authenticated POST, unauthenticated
401, carrier reload and consumer disposal; this is not only a mock registry test.

The former rc.1 layout patch is retired and retained only in Git history.
The current release provides native right-sidebar docking pages without its old blank-session
width restriction. The workspace's `patchedDependencies` is the active patch
list; bootstrap links those exact patched artifacts and retires only its own
previous links during upgrades.
