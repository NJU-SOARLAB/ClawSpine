import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { ArenaHttpError, HttpArenaBackend } from "../src/http-backend.js";
import { HttpUnifiedSimBackend } from "../src/unified-http.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(status: number, body: string) {
  const server = createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" }); response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

for (const client of ["native", "legacy"] as const) {
  async function call(status: number, body: string) {
    const url = await fixture(status, body);
    if (client === "native") {
      const backend = new HttpUnifiedSimBackend(url, "/unused-test-token");
      cleanups.push(() => backend.close());
      return backend.request("/v1/execute", {});
    }
    const backend = new HttpArenaBackend(url, "/unused-test-token");
    cleanups.push(() => backend.close());
    return backend.admit({} as Parameters<HttpArenaBackend["admit"]>[0], new AbortController().signal);
  }

  it.each([
    ["reflex durationMs must be a positive multiple of 20 ms", "positive multiple of 20 ms"],
    ["whole_body durationMs must match the native 20 ms control tick", "positive multiple of 20 ms"],
    ["whole_body target exceeds configured joint interpolation speed: right_wrist_yaw_joint", "longer or intermediate segment"],
    ["whole_body target outside actual robot joint limits: right_wrist_yaw_joint", "read current joint limits"],
  ])(`${client}: rejected requests expose actionable controller guidance: %s`, async (error, hint) => {
    const failure = await call(400, JSON.stringify({ error })).catch(error => error);
    expect(failure).toBeInstanceOf(ArenaHttpError);
    expect(failure.status).toBe(400);
    expect(failure.message).toContain("ARENA_HTTP_400");
    expect(failure.message).toContain(hint);
  });

  it.each([
    [400, JSON.stringify({ error: "secret /home/user/token" })],
    [400, JSON.stringify({ error: "whole_body target outside actual robot joint limits: /home/user/token" })],
    [400, JSON.stringify({ error: "reflex durationMs must be a positive multiple of 20 ms /private/token" })],
    [400, JSON.stringify({ error: "reflex durationMs must be a positive multiple of 20 ms", padding: "x".repeat(5000) })],
    [400, "malformed-json /private/token"],
    [500, JSON.stringify({ error: "reflex durationMs must be a positive multiple of 20 ms" })],
  ])(`${client}: unknown or untrusted error bodies stay redacted (%i)`, async (status, body) => {
    const failure = await call(status, body).catch(error => error);
    expect(failure).toBeInstanceOf(ArenaHttpError);
    expect(failure.hint).toBeUndefined();
    expect(failure.message).toBe(`ARENA_HTTP_${status}: ${client === "native" ? "/v1/execute" : "/v1/admit"}`);
  });

  it(`${client}: successful responses retain their original contents`, async () => {
    const value = await call(200, JSON.stringify({ untouched: true }));
    expect(client === "native" ? await (value as Response).json() : value).toEqual({ untouched: true });
  });
}
