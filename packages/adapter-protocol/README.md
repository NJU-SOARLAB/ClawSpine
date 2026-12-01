# @clawspine/adapter-protocol

Host-neutral, versioned protocol between an Agent/channel adapter and a
ClawSpine robot runtime. It does not expose Harness, ROS, or platform
types.

## Protocol v2

The first frame is `hello`. Authentication material is allowed only in that
frame. The server returns `hello_ack` with the protocol version, capabilities,
heartbeat policy, Session ID, and the server-established `principal`. A client
must never treat its own requested ID or metadata as an authenticated role.

Tool lifecycle frames are:

```text
tool.call -> tool.progress* -> tool.result
          \-> tool.cancel -> tool.cancel_ack
```

Every call carries `command_id`, `run_id`, `robot_id`, `tool_name`, arguments,
and an absolute deadline. `command_id` is the physical idempotency key. An
identical replay returns the cached terminal result; conflicting reuse fails.
Progress is never terminal.

State uses `state.snapshot` and `state.delta`. Robot events carry an `event_id`,
`run_id`, source, severity, timestamp, and structured data. Binary media never
travels inline in a tool result: the result carries content-addressed media
references, and the client retrieves bounded `media.chunk` frames with
`media.fetch`.

The complete machine-readable contract is
[`schema/protocol-v2.schema.json`](./schema/protocol-v2.schema.json). Golden
fixtures and codec tests are kept with the package.

The schema retains a version-negotiation capability for external shims. No
Protocol v1 translator or retired agent-host implementation ships here; the
native DSH entry does not use this remote transport.
