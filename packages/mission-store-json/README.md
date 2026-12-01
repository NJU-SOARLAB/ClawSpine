# @clawspine/mission-store-json

Explicit-path durable authority for Mission Agent state. The Cordis row is
safe to install in every profile: when `path` is omitted it registers no
service and performs no filesystem writes. If a deployment enables
`mission-agent`, it must configure an absolute path or the adapter fails closed
with `MISSION_STORE_UNAVAILABLE`; production never falls back to memory.

The file is a checksummed operation snapshot committed via file `fsync`, atomic
rename, and directory `fsync`. Restart replays the journal through
`@clawspine/core` so revisions, original-create idempotency, legal transitions,
and terminal retention retain the same semantics. Unexpected file changes,
checksum/schema damage, replay-invalid operations, or a retention mismatch are
rejected without overwriting the authoritative file.

Each successful mutation compacts operation epochs that have left the domain's
bounded terminal retention. Retained and active records keep their original
create plus later updates, so create idempotency and revision CAS survive while
evicted history cannot grow the file without bound.

Configure it in the profile-owned `cordis.patch.yml` before enabling a Mission
Agent connection:

```yaml
- id: clawspine-mission-store-json
  config:
    path: /absolute/deployment-owned/path/missions.json
    completedRetention: 1000

- id: clawspine-dsh-adapter
  config:
    agents:
      - pluginId: mission-agent
        robotId: g1
        principalId: mission-g1
        tokenEnv: CLAWSPINE_MISSION_G1_TOKEN
        openMode: create
```

The first mutation creates parent directories and the snapshot with mode
`0600`. Merely booting the row never creates the file.
