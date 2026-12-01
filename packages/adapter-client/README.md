# @clawspine/adapter-client

Instance-scoped WebSocket client for ClawSpine Protocol v2. It provides
capability negotiation, calls, progress, terminal results, cancellation,
heartbeat supervision, reconnect, pending-call cleanup, state/event streams,
and chunked media retrieval.

The client owns no Agent or robot policy. Credentials are accepted separately
from client metadata, sent only in `hello`, redacted from inbound diagnostics,
and never exposed through `NegotiatedSession`.

```ts
const client = new ClawSpineAdapterClient({
  url: "ws://127.0.0.1:9090/ws",
  client: { id: "mission", name: "Mission adapter" },
  robotId: "g1",
  auth: { token: process.env.CLAWSPINE_ADAPTER_TOKEN! },
});

await client.connect();
const result = await client.call("get_pose", {}, {
  commandId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
});
```

Create one client per independently authenticated adapter identity. Do not share
an instance across independently authenticated users or Agent principals.
