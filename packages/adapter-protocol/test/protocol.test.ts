import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  PROTOCOL_V2,
  CAPABILITY_TOOL_CALLS,
  ProtocolDecodeError,
  V2_JSON_CODEC,
  capabilityNames,
  decodeV2Message,
  encodeV2Message,
  hasCapability,
  bindPrincipalToToolCall,
  indexProtocolShims,
  parseV2Message,
  type HeartbeatMessage,
  type LegacyProtocolShim,
} from "../src/index.js";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(readFileSync(join(packageDir, "schema/protocol-v2.schema.json"), "utf8"));

function loadFixtures(kind: "valid" | "invalid"): Array<{ name: string; value: unknown }> {
  const directory = join(packageDir, "fixtures", kind);
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      name,
      value: JSON.parse(readFileSync(join(directory, name), "utf8")),
    }));
}

describe("Protocol v2 JSON Schema", () => {
  const validate = new Ajv2020({ allErrors: true, strict: true }).compile(schema);

  for (const fixture of loadFixtures("valid")) {
    it(`accepts ${fixture.name}`, () => {
      expect(validate(fixture.value), JSON.stringify(validate.errors)).toBe(true);
      expect(() => parseV2Message(fixture.value)).not.toThrow();
    });
  }

  for (const fixture of loadFixtures("invalid")) {
    it(`rejects ${fixture.name}`, () => {
      expect(validate(fixture.value)).toBe(false);
      expect(() => parseV2Message(fixture.value)).toThrow(ProtocolDecodeError);
    });
  }
});

describe("v2 codec", () => {
  it("round trips a typed message", () => {
    const message: HeartbeatMessage = {
      protocol_version: PROTOCOL_V2,
      type: "heartbeat",
      message_id: "msg_hb",
      timestamp_ms: 123,
      session_id: "session_1",
      payload: { heartbeat_id: "hb_1" },
    };

    expect(decodeV2Message(encodeV2Message(message))).toEqual(message);
    expect(V2_JSON_CODEC.decode(V2_JSON_CODEC.encode(message))).toEqual(message);
  });

  it("rejects invalid JSON and unknown message types", () => {
    expect(() => decodeV2Message("not-json")).toThrow(ProtocolDecodeError);
    expect(() =>
      parseV2Message({
        protocol_version: "2.0",
        type: "future_type",
        message_id: "msg_1",
        timestamp_ms: 1,
        payload: {},
      }),
    ).toThrow("unknown message type");
  });
});

describe("capabilities and legacy shim boundary", () => {
  it("indexes capability names", () => {
    const capabilities = [{ name: CAPABILITY_TOOL_CALLS }, { name: "vendor.feature" }];
    expect(capabilityNames(capabilities)).toEqual(
      new Set(["adapter.tool-calls", "vendor.feature"]),
    );
    expect(hasCapability(capabilities, CAPABILITY_TOOL_CALLS)).toBe(true);
    expect(hasCapability(capabilities, "adapter.cancel")).toBe(false);
  });

  it("binds trusted principal context outside the wire message", () => {
    const wireCall = loadFixtures("valid").find(({ name }) => name === "call.json")?.value;
    const parsed = parseV2Message(wireCall);
    expect(parsed.type).toBe("tool.call");
    if (parsed.type !== "tool.call") throw new Error("expected tool.call fixture");

    const authorized = bindPrincipalToToolCall(parsed, {
      principal_id: "principal_server_established",
      roles: ["robot.operator"],
    });

    expect(authorized.principal.principal_id).toBe("principal_server_established");
    expect("principal" in authorized.message.payload).toBe(false);
  });

  it("indexes one shim per legacy protocol version", () => {
    const shim: LegacyProtocolShim = {
      protocolVersion: "1.0",
      advertisedCapabilities: [],
      encode: (message) => JSON.stringify({ legacy: message }),
      decode: (data) => {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array);
        return JSON.parse(text).legacy;
      },
    };
    expect(indexProtocolShims([shim]).get("1.0")).toBe(shim);
    expect(() => indexProtocolShims([shim, shim])).toThrow("duplicate protocol shim");
  });
});
