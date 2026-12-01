import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebServer } from "@clawspine/dsh-runtime/compat/ui-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindRobotMediaRoute,
  createRobotMediaHttpHandler,
  RobotMediaRegistry,
} from "../src/media-host.js";

function tokens(): () => string {
  let counter = 0;
  return () => {
    const value = Buffer.alloc(32);
    value.writeUInt32BE(++counter, 28);
    return value.toString("base64url");
  };
}

async function listen(registry: RobotMediaRegistry): Promise<{
  readonly origin: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer(createRobotMediaHttpHandler(registry));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    }),
  };
}

const registries: RobotMediaRegistry[] = [];

function registry(options: ConstructorParameters<typeof RobotMediaRegistry>[0] = {}): RobotMediaRegistry {
  const value = new RobotMediaRegistry({ randomToken: tokens(), ...options });
  registries.push(value);
  return value;
}

afterEach(() => {
  for (const value of registries.splice(0)) value.dispose();
});

describe("RobotMediaRegistry", () => {
  it("serves immutable bytes through an opaque short-lived root-relative URL", async () => {
    let now = 1_000;
    const media = registry({ now: () => now, ttlMs: 500, maxTtlMs: 1_000 });
    const provider = media.registerProvider("g1-camera");
    const published = provider.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/jpeg",
      data: Uint8Array.from([0xff, 0xd8, 0xff]),
    });
    expect(published.url).toMatch(/^\/clawspine\/media\/[A-Za-z0-9_-]{43}$/);
    expect(published.url).not.toContain("g1-camera");
    expect(published.url).not.toContain("rgb");
    expect(published).toMatchObject({ bytes: 3, expiresAtMs: 1_500 });

    const http = await listen(media);
    try {
      const response = await fetch(`${http.origin}${published.url}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("content-length")).toBe("3");
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff]);

      const head = await fetch(`${http.origin}${published.url}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("3");

      now = 1_501;
      const expired = await fetch(`${http.origin}${published.url}`);
      expect(expired.status).toBe(404);
      expect(expired.headers.get("cache-control")).toContain("no-store");
    } finally {
      await http.close();
    }
  });

  it("supports bounded lazy readers and revokes every URL when its provider unloads", async () => {
    const media = registry({ maxEntries: 2, maxMediaBytes: 4, maxTotalBytes: 6 });
    const first = media.registerProvider("rgb-provider");
    const old = first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/png",
      data: Uint8Array.from([1, 2, 3]),
    });
    const lazyRead = vi.fn(async () => Uint8Array.from([4, 5, 6]));
    const lazy = first.publish({
      robotId: "g1",
      kind: "depth",
      mediaType: "image/png",
      bytes: 3,
      read: lazyRead,
    });
    const latest = first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/jpeg",
      data: Uint8Array.from([7, 8, 9]),
    });

    const http = await listen(media);
    try {
      expect((await fetch(`${http.origin}${old.url}`)).status).toBe(404);
      const response = await fetch(`${http.origin}${lazy.url}`);
      expect(response.status).toBe(200);
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([4, 5, 6]);
      expect(lazyRead).toHaveBeenCalledOnce();
      first.dispose();
      expect((await fetch(`${http.origin}${lazy.url}`)).status).toBe(404);
      expect((await fetch(`${http.origin}${latest.url}`)).status).toBe(404);
    } finally {
      await http.close();
    }
  });

  it("renews a provider-owned live URL without copying or resurrecting its body", async () => {
    let now = 1_000;
    const media = registry({ now: () => now, ttlMs: 500, maxTtlMs: 1_000 });
    const first = media.registerProvider("camera-a");
    const second = media.registerProvider("camera-b");
    const published = first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/png",
      data: Uint8Array.from([1, 2, 3]),
    });

    now = 1_400;
    expect(second.renew(published.url)).toBeUndefined();
    expect(first.renew(published.url)).toEqual({
      ...published,
      expiresAtMs: 1_900,
    });
    expect(() => first.renew(published.url, 1_001)).toThrow(/exceeds maxTtlMs/);

    const http = await listen(media);
    try {
      now = 1_800;
      expect((await fetch(`${http.origin}${published.url}`)).status).toBe(200);
      now = 1_901;
      expect(first.renew(published.url)).toBeUndefined();
      expect((await fetch(`${http.origin}${published.url}`)).status).toBe(404);
    } finally {
      await http.close();
    }
  });

  it("rejects unsafe media metadata, oversize bodies, duplicate providers, and cross-provider revoke", () => {
    const media = registry({ maxMediaBytes: 3, maxTotalBytes: 3 });
    const first = media.registerProvider("camera-a");
    expect(() => media.registerProvider("camera-a")).toThrow(/already registered/);
    expect(() => first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "text/html",
      data: Uint8Array.from([1]),
    })).toThrow(/Unsupported/);
    expect(() => first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/png",
      data: Uint8Array.from([1, 2, 3, 4]),
    })).toThrow(/byte length/);
    const published = first.publish({
      robotId: "g1",
      kind: "rgb",
      mediaType: "image/png",
      data: Uint8Array.from([1, 2, 3]),
    });
    const second = media.registerProvider("camera-b");
    expect(second.revoke(published.url)).toBe(false);
    expect(first.revoke(published.url)).toBe(true);
    expect(first.revoke(published.url)).toBe(false);
  });

  it("fails closed on non-loopback Web exposure unless auth and TLS are both attested", () => {
    const media = registry();
    const dispose = vi.fn();
    const register = vi.fn(() => dispose);
    const publicServer = { host: "0.0.0.0", register } as unknown as WebServer;
    expect(() => bindRobotMediaRoute(publicServer, media)).toThrow(/external auth and TLS/);
    expect(register).not.toHaveBeenCalled();
    expect(() => bindRobotMediaRoute(publicServer, media, {
      externalAuthAcknowledged: true,
      tlsTerminationAcknowledged: false,
    })).toThrow(/external auth and TLS/);
    const release = bindRobotMediaRoute(publicServer, media, {
      externalAuthAcknowledged: true,
      tlsTerminationAcknowledged: true,
    });
    expect(register).toHaveBeenCalledWith(expect.objectContaining({
      kind: "prefix",
      path: "/clawspine/media",
    }));
    release();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("does not serve a lazy reader that violates its declared byte length", async () => {
    const media = registry();
    const provider = media.registerProvider("camera");
    const published = provider.publish({
      robotId: "g1",
      kind: "depth",
      mediaType: "image/png",
      bytes: 3,
      read: () => Uint8Array.from([1, 2]),
    });
    const http = await listen(media);
    try {
      const response = await fetch(`${http.origin}${published.url}`);
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).toBe("");
    } finally {
      await http.close();
    }
  });
});
