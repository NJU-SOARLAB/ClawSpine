import { once } from "node:events";
import { type AddressInfo } from "node:net";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPABILITY_CANCEL,
  CAPABILITY_EVENTS,
  CAPABILITY_HEARTBEAT,
  CAPABILITY_MEDIA_FETCH,
  CAPABILITY_MEDIA_REFERENCE,
  CAPABILITY_PROGRESS,
  CAPABILITY_STATE_DELTA,
  CAPABILITY_STATE_SNAPSHOT,
  CAPABILITY_TOOL_CALLS,
  PROTOCOL_V2,
  decodeV2Message,
  encodeV2Message,
  type CapabilityDescriptor,
  type HeartbeatPolicy,
  type HelloMessage,
  type JsonValue,
  type LegacyProtocolShim,
  type ProtocolMessageV2,
  type ToolCallMessage,
} from "@clawspine/adapter-protocol";
import {
  CallCancelledError,
  ClawSpineAdapterClient,
  DisconnectedError,
  NegotiationError,
  RemoteCallError,
} from "../src/index.js";

type MockServer = {
  server: WebSocketServer;
  url: string;
  sockets: Set<WebSocket>;
  connections: number;
};

const clients: ClawSpineAdapterClient[] = [];
const servers: MockServer[] = [];
let messageCounter = 0;

function message<T extends ProtocolMessageV2["type"]>(
  type: T,
  payload: Extract<ProtocolMessageV2, { type: T }>["payload"],
  requestId?: string,
  sessionId = "session_test",
): Extract<ProtocolMessageV2, { type: T }> {
  messageCounter += 1;
  return {
    protocol_version: PROTOCOL_V2,
    type,
    message_id: `server_msg_${messageCounter}`,
    timestamp_ms: Date.now(),
    ...(type === "hello_ack" ? {} : { session_id: sessionId }),
    ...(requestId ? { request_id: requestId } : {}),
    payload,
  } as unknown as Extract<ProtocolMessageV2, { type: T }>;
}

function send(ws: WebSocket, value: ProtocolMessageV2): void {
  ws.send(encodeV2Message(value));
}

const DEFAULT_SERVER_CAPABILITIES: CapabilityDescriptor[] = [
  { name: CAPABILITY_TOOL_CALLS },
  { name: CAPABILITY_PROGRESS },
  { name: CAPABILITY_CANCEL },
  { name: CAPABILITY_HEARTBEAT },
  { name: CAPABILITY_EVENTS },
  { name: CAPABILITY_STATE_SNAPSHOT },
  { name: CAPABILITY_STATE_DELTA },
  { name: CAPABILITY_MEDIA_REFERENCE },
  { name: CAPABILITY_MEDIA_FETCH },
];

async function createServer(options: {
  capabilities?: CapabilityDescriptor[];
  selectedVersion?: string;
  heartbeat?: HeartbeatPolicy;
  onHello?: (hello: HelloMessage, connectionNumber: number) => void;
  onMessage?: (ws: WebSocket, data: RawData, connectionNumber: number) => void;
} = {}): Promise<MockServer> {
  const server = new WebSocketServer({ port: 0 });
  await once(server, "listening");
  const sockets = new Set<WebSocket>();
  const mock: MockServer = {
    server,
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sockets,
    connections: 0,
  };
  servers.push(mock);

  server.on("connection", (ws) => {
    sockets.add(ws);
    mock.connections += 1;
    const connectionNumber = mock.connections;
    let negotiated = false;
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (data) => {
      if (!negotiated) {
        const hello = decodeV2Message(data);
        expect(hello.type).toBe("hello");
        if (hello.type !== "hello") throw new Error("expected hello");
        options.onHello?.(hello, connectionNumber);
        negotiated = true;
        send(
          ws,
          message("hello_ack", {
            server: { id: "mock-spine", name: "Mock ClawSpine", version: "2.0-test" },
            selected_protocol_version: options.selectedVersion ?? PROTOCOL_V2,
            session_id: `session_${connectionNumber}`,
            principal: {
              principal_id: "principal_test_operator",
              roles: ["robot.operator"],
              auth_method: "test",
            },
            capabilities: options.capabilities ?? DEFAULT_SERVER_CAPABILITIES,
            ...(options.heartbeat ? { heartbeat: options.heartbeat } : {}),
          }),
        );
        return;
      }
      options.onMessage?.(ws, data, connectionNumber);
    });
  });

  return mock;
}

function createClient(
  url: string,
  overrides: Partial<ConstructorParameters<typeof ClawSpineAdapterClient>[0]> = {},
): ClawSpineAdapterClient {
  const client = new ClawSpineAdapterClient({
    url,
    client: { id: "test-client", name: "Test Harness" },
    robotId: "robot_test",
    reconnect: { enabled: false, jitterRatio: 0 },
    ...overrides,
  });
  clients.push(client);
  return client;
}

function waitForEvent<K extends Parameters<ClawSpineAdapterClient["on"]>[0]>(
  client: ClawSpineAdapterClient,
  name: K,
): Promise<unknown> {
  return new Promise((resolve) => {
    const unsubscribe = client.on(name, (event: never) => {
      unsubscribe();
      resolve(event);
    });
  });
}

function correlatedProgress(call: ToolCallMessage, sequence: number, progress: number) {
  return message(
    "tool.progress",
    {
      command_id: call.payload.command_id,
      run_id: call.payload.run_id,
      sequence,
      progress,
    },
    call.request_id,
  );
}

function correlatedResult(
  call: ToolCallMessage,
  payload: Omit<Extract<ProtocolMessageV2, { type: "tool.result" }>["payload"], "command_id" | "run_id">,
) {
  return message(
    "tool.result",
    {
      command_id: call.payload.command_id,
      run_id: call.payload.run_id,
      ...payload,
    },
    call.request_id,
  );
}

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.disconnect("test cleanup")));
  for (const mock of servers.splice(0)) {
    for (const socket of mock.sockets) socket.terminate();
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
  }
});

describe("ClawSpineAdapterClient", () => {
  it("authenticates in hello and exposes only the server-established principal", async () => {
    const token = "adapter-auth-value-for-test";
    let hello!: HelloMessage;
    const mock = await createServer({ onHello: (value) => (hello = value) });
    const client = createClient(mock.url, { auth: { token } });
    const states: unknown[] = [];
    client.on("state", (state) => states.push(state));

    const session = await client.connect();

    expect(hello.payload.auth).toEqual({ scheme: "bearer", token });
    expect(session.principal).toEqual(
      expect.objectContaining({ principal_id: "principal_test_operator", roles: ["robot.operator"] }),
    );
    expect(JSON.stringify(session)).not.toContain(token);
    expect(JSON.stringify(states)).not.toContain(token);

    const eventPromise = waitForEvent(client, "event");
    send(
      [...mock.sockets][0]!,
      message("event", {
        event_id: "evt_secret_echo",
        run_id: "run_test",
        source: { kind: "adapter", id: "mock-spine" },
        timestamp_ms: Date.now(),
        severity: "warning",
        name: "server.echo",
        metadata: { echoed: `Bearer ${token}` },
      }),
    );
    const emitted = await eventPromise;
    expect(JSON.stringify(emitted)).not.toContain(token);
    expect(emitted).toMatchObject({ payload: { metadata: { echoed: "Bearer [REDACTED]" } } });
  });

  it("sends stable command/run/robot IDs and keeps progress non-terminal", async () => {
    const progress = vi.fn();
    const mock = await createServer({
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type !== "tool.call") return;
        expect(incoming.payload).toMatchObject({
          command_id: "cmd_navigation",
          run_id: "run_mission",
          robot_id: "robot_override",
          tool_name: "robot.navigate",
        });
        send(ws, correlatedProgress(incoming, 0, 0.2));
        send(ws, correlatedProgress(incoming, 0, 0.3));
        send(ws, correlatedProgress(incoming, 1, 0.8));
        send(
          ws,
          correlatedResult(incoming, { status: "ok", output: { pose: [1, 2, 0] } }),
        );
      },
    });
    const client = createClient(mock.url);
    await client.connect();

    const handle = client.startCall(
      "robot.navigate",
      { destination: "door" },
      {
        commandId: "cmd_navigation",
        runId: "run_mission",
        robotId: "robot_override",
        onProgress: progress,
      },
    );
    const result = await handle.result;

    expect(handle).toMatchObject({
      commandId: "cmd_navigation",
      runId: "run_mission",
      robotId: "robot_override",
      toolName: "robot.navigate",
    });
    expect(progress).toHaveBeenCalledTimes(2);
    expect(result).toEqual(expect.objectContaining({ status: "ok", output: { pose: [1, 2, 0] } }));
    expect(client.pendingCallCount).toBe(0);
  });

  it("rejects a remote tool error with structured details", async () => {
    const mock = await createServer({
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type === "tool.call") {
          send(
            ws,
            correlatedResult(incoming, {
              status: "error",
              error: { code: "RESOURCE_BUSY", message: "chassis is locked", retryable: true },
            }),
          );
        }
      },
    });
    const client = createClient(mock.url);
    await client.connect();

    await expect(client.call("robot.walk", {})).rejects.toMatchObject({
      name: "RemoteCallError",
      remote: { code: "RESOURCE_BUSY", retryable: true },
    } satisfies Partial<RemoteCallError>);
  });

  it("sends correlated cancel, emits its ack, and rejects a cancelled result", async () => {
    let call!: ToolCallMessage;
    let resolveCallReceived!: () => void;
    const callReceived = new Promise<void>((resolve) => (resolveCallReceived = resolve));
    const mock = await createServer({
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type === "tool.call") {
          call = incoming;
          resolveCallReceived();
          return;
        }
        if (incoming.type === "tool.cancel") {
          expect(incoming.payload).toMatchObject({
            command_id: call.payload.command_id,
            run_id: call.payload.run_id,
          });
          send(
            ws,
            message(
              "tool.cancel_ack",
              { ...incoming.payload, accepted: true },
              incoming.request_id,
            ),
          );
          send(
            ws,
            correlatedResult(call, {
              status: "cancelled",
              error: { code: "CANCELLED", message: "cancelled by caller" },
            }),
          );
        }
      },
    });
    const client = createClient(mock.url);
    await client.connect();
    const cancelAck = waitForEvent(client, "cancelAck");

    const handle = client.startCall("robot.navigate", { destination: "lab" });
    await callReceived;
    expect(handle.cancel("new destination")).toBe(true);

    await expect(handle.result).rejects.toBeInstanceOf(CallCancelledError);
    await expect(cancelAck).resolves.toMatchObject({ request_id: handle.requestId });
  });

  it("emits snapshots, deltas, and media references", async () => {
    const mock = await createServer();
    const client = createClient(mock.url);
    await client.connect();
    const stateSnapshot = waitForEvent(client, "stateSnapshot");
    const stateDelta = waitForEvent(client, "stateDelta");
    const mediaReference = waitForEvent(client, "mediaReference");
    const socket = [...mock.sockets][0]!;

    send(
      socket,
      message("state.snapshot", {
        robot_id: "robot_test",
        revision: 4,
        captured_at_ms: Date.now(),
        state: { battery: 90 },
      }),
    );
    send(
      socket,
      message("state.delta", {
        robot_id: "robot_test",
        base_revision: 4,
        revision: 5,
        observed_at_ms: Date.now(),
        changes: { battery: 89 },
      }),
    );
    send(
      socket,
      message("media.reference", {
        run_id: "run_test",
        references: [{ media_id: "media_1", kind: "image", mime_type: "image/png" }],
      }),
    );

    await expect(stateSnapshot).resolves.toMatchObject({ payload: { revision: 4 } });
    await expect(stateDelta).resolves.toMatchObject({ payload: { base_revision: 4, revision: 5 } });
    await expect(mediaReference).resolves.toMatchObject({
      payload: { references: [{ media_id: "media_1" }] },
    });
  });

  it("fetches referenced media through ordered, dedicated chunks", async () => {
    const mediaChunk = vi.fn();
    const mock = await createServer({
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type !== "media.fetch") return;
        expect(incoming.payload).toEqual({ media_id: "media_1" });
        send(
          ws,
          message(
            "media.chunk",
            { media_id: "media_1", offset: 2, data_base64: "AwQ=", eof: true, total_size_bytes: 4 },
            incoming.request_id,
          ),
        );
        send(
          ws,
          message(
            "media.chunk",
            { media_id: "media_1", offset: 0, data_base64: "AQI=", eof: false },
            incoming.request_id,
          ),
        );
      },
    });
    const client = createClient(mock.url);
    client.on("mediaChunk", mediaChunk);
    await client.connect();

    const fetched = await client.fetchMedia("media_1");

    expect([...fetched.data]).toEqual([1, 2, 3, 4]);
    expect(fetched.totalSizeBytes).toBe(4);
    expect(mediaChunk).toHaveBeenCalledTimes(2);
    expect(client.pendingMediaFetchCount).toBe(0);
  });

  it("rejects all pending work immediately when disconnected", async () => {
    const mock = await createServer({
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type === "tool.call" || incoming.type === "media.fetch") {
          ws.close(1011, "robot offline");
        }
      },
    });
    const client = createClient(mock.url);
    await client.connect();

    const call = client.call("robot.long_task", {}, { timeoutMs: 10_000 });
    const media = client.fetchMedia("media_pending", { timeoutMs: 10_000 });
    await expect(call).rejects.toBeInstanceOf(DisconnectedError);
    await expect(media).rejects.toBeInstanceOf(DisconnectedError);
    expect(client.pendingCallCount).toBe(0);
    expect(client.pendingMediaFetchCount).toBe(0);
    expect(client.state).toBe("closed");
  });

  it("reconnects with a fresh negotiated session and principal", async () => {
    const mock = await createServer();
    const client = createClient(mock.url, {
      client: { id: "reconnect-client", name: "Reconnect Harness" },
      reconnect: {
        enabled: true,
        initialDelayMs: 10,
        maxDelayMs: 10,
        jitterRatio: 0,
        maxAttempts: 3,
      },
    });
    await client.connect();
    const reconnected = waitForEvent(client, "reconnected");

    [...mock.sockets][0]!.close(1012, "restart");
    await expect(reconnected).resolves.toMatchObject({
      sessionId: "session_2",
      principal: { principal_id: "principal_test_operator" },
    });
    expect(mock.connections).toBe(2);
    expect(client.isReady).toBe(true);
  });

  it("sends heartbeat, accepts ack, and acknowledges server heartbeats", async () => {
    let clientHeartbeatCount = 0;
    let serverAckResolve!: () => void;
    const serverAck = new Promise<void>((resolve) => (serverAckResolve = resolve));
    const mock = await createServer({
      heartbeat: { interval_ms: 15, timeout_ms: 100 },
      onMessage: (ws, data) => {
        const incoming = decodeV2Message(data);
        if (incoming.type === "heartbeat") {
          clientHeartbeatCount += 1;
          send(ws, message("heartbeat_ack", incoming.payload));
        } else if (incoming.type === "heartbeat_ack" && incoming.payload.heartbeat_id === "server_hb") {
          serverAckResolve();
        }
      },
    });
    const client = createClient(mock.url);
    await client.connect();

    send([...mock.sockets][0]!, message("heartbeat", { heartbeat_id: "server_hb" }));
    await serverAck;
    await vi.waitFor(() => expect(clientHeartbeatCount).toBeGreaterThan(0), { timeout: 500 });
    expect(client.isReady).toBe(true);
  });

  it("fails negotiation when a required capability is missing", async () => {
    const mock = await createServer({ capabilities: [] });
    const client = createClient(mock.url);

    await expect(client.connect()).rejects.toBeInstanceOf(NegotiationError);
    expect(client.isReady).toBe(false);
  });

  it("rejects attempts to copy auth into metadata", async () => {
    const token = "isolated-auth-value";
    expect(
      () =>
        new ClawSpineAdapterClient({
          url: "ws://127.0.0.1:1",
          client: { id: "bad", name: "bad", metadata: { token } },
          auth: { token },
        }),
    ).toThrow("forbidden in client metadata");

    const mock = await createServer();
    const client = createClient(mock.url, { auth: { token } });
    await client.connect();
    expect(() => client.startCall("robot.test", {}, { metadata: { copied: token } })).toThrow(
      "forbidden in call metadata",
    );
  });

  it("selects an injected v1 shim without importing a legacy data model", async () => {
    const shim: LegacyProtocolShim = {
      protocolVersion: "1.0",
      advertisedCapabilities: [{ name: CAPABILITY_TOOL_CALLS }],
      encode: (value) => JSON.stringify({ legacy_v1: value }),
      decode: (data) => {
        const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
        return JSON.parse(text).legacy_v1 as ProtocolMessageV2;
      },
    };
    const mock = await createServer({
      selectedVersion: "1.0",
      capabilities: [{ name: CAPABILITY_TOOL_CALLS }],
      onMessage: (ws, data) => {
        const wrapped = JSON.parse(Buffer.from(data as Buffer).toString("utf8"));
        const incoming = wrapped.legacy_v1 as ProtocolMessageV2;
        if (incoming.type === "tool.call") {
          ws.send(
            JSON.stringify({
              legacy_v1: correlatedResult(incoming, {
                status: "ok",
                output: "translated through shim" as JsonValue,
              }),
            }),
          );
        }
      },
    });
    const client = createClient(mock.url, {
      client: { id: "legacy-client", name: "Legacy Test" },
      protocolShims: [shim],
    });

    const session = await client.connect();
    const result = await client.call("legacy.operation", {});

    expect(session.protocolVersion).toBe("1.0");
    expect(result.output).toBe("translated through shim");
  });
});
