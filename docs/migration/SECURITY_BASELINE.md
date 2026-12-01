# Security and credential hygiene

The current native DSH path uses native first-link Web authentication, a local
robot service boundary and human-authored settings/rules. It is a **trusted
research environment**, not an adversarial sandbox or a safety-certified robot
control system.

## Secrets

Provider credentials belong in native credential storage or environment
references. Do not put them in scene files, prompts, tool metadata, committed
configuration, screenshots, recordings or public run manifests. The launcher
inherits the permitted provider configuration without copying sessions or Web
authentication; see [provider inheritance](../demos/native-provider-inheritance.md).

Credentials previously exposed in repository history or diagnostic output must
be revoked by their owner. Removing a value from the working tree does not revoke
it or remove it from old commits. Historical locations include the now-deleted
ClawSpine Python integration scripts and older platform HR YAML files. History
rewrites require explicit coordination with collaborators; cleanup is not a
reason to silently rewrite shared commits.

Run `corepack pnpm@11.7.0 security:secrets` before publication. The scanner reports
paths rather than candidate values. A passing scan does not prove that historical
credentials are safe or that a remote provider will accept the current key.

## Native network boundary

- DSH owns first-link authentication, cookies, Host trust and Origin validation.
  Plugin media/model routes reuse the same native request guard.
- Web UI may listen on configured LAN/Tailscale interfaces. Body and simulation
  lifecycle services remain on loopback and are not separately exposed.
- The first-authentication link grants meaningful access to a coding/robot
  session. Share it only with trusted users. Plain LAN HTTP is unencrypted.
- Listening on a port is not proof of remote reachability or firewall isolation.
  Validate the actual remote device and trust configuration; see
  [network behavior](../demos/native-dsh-startup.md).
- Simulation reset targets only the current run's owned simulator instance. It
  does not accept arbitrary containers or shell commands.

## Control and observation boundary

Human stop, observation permissions and privileged scene access remain explicit.
A model-requested reset does not silently cancel a newer human stop. Resource
leases remain held until physical execution drains; logical cancellation alone
is not physical stop evidence. The future learned Safety Intent Kernel is
[unimplemented](SAFETY_KERNEL_TODO.md), not a safety claim.

Settings/tool filtering protects the standard interface. A trusted coding agent
with unrestricted same-process filesystem or shell access is **not** isolated
from all host data by those filters. Full adversarial RSI requires a separately
designed sandbox, credential isolation and deployment threat model. Do not
advertise observation checkboxes as a complete containment mechanism.

For explicitly selected remote Protocol v2 deployments, endpoint authentication,
server-established principals and physical authority remain the responsibility
of that deployment. The retired Python server and channel adapters are not
available as fallback authorities on `main`.
