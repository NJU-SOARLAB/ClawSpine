import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebRoute, WebServer } from "@clawspine/dsh-runtime/compat/ui-host";
import { describe, expect, it, vi } from "vitest";
import { guardRobotWebRoute, type RobotBrowserAuth } from "../src/web-route-auth.js";
import { bindRobotMediaRoute, RobotMediaRegistry } from "../src/media-host.js";
import { bindRobotModelRoute, RobotModelRegistry } from "../src/model-host.js";

describe("native DSH auth on robot HTTP resources", () => {
  it("uses the existing request rejection for both 401 and 403 without touching resource bytes", async () => {
    let rejection: 401 | 403 | undefined = 401;
    const connection: RobotBrowserAuth = { requestRejection: vi.fn(() => rejection) };
    const resource = vi.fn((_req: IncomingMessage, res: ServerResponse) => { res.end("protected camera"); });
    const server = createServer(guardRobotWebRoute({ host: "0.0.0.0" }, resource, connection));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const status of [401, 403] as const) {
        rejection = status;
        const denied = await fetch(origin + "/clawspine/media/item");
        expect(denied.status).toBe(status);
        expect(denied.headers.get("cache-control")).toBe("no-store");
        expect(await denied.text()).toBe("");
      }
      expect(resource).not.toHaveBeenCalled();
      rejection = undefined;
      const allowed = await fetch(origin + "/clawspine/media/item");
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toBe("protected camera");
      expect(resource).toHaveBeenCalledOnce();
      expect(connection.requestRejection).toHaveBeenCalledTimes(3);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it("both route binders protect exact requests using native auth, with no TLS or second-login flags", () => {
    const routes: WebRoute[] = [];
    const webServer = { host: "0.0.0.0", register: (route: WebRoute) => { routes.push(route); return () => {}; } } as unknown as WebServer;
    const connection: RobotBrowserAuth = { requestRejection: vi.fn(() => 403 as const) };
    const media = new RobotMediaRegistry(), model = new RobotModelRegistry();
    try {
      bindRobotMediaRoute(webServer, media, {}, connection);
      bindRobotModelRoute(webServer, model, {}, connection);
      expect(routes.map(route => route.path)).toEqual(["/clawspine/media", "/clawspine/model"]);
      for (const route of routes) {
        const req = {} as IncomingMessage;
        const res = { statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
        route.handler(req, res as unknown as ServerResponse);
        expect(connection.requestRejection).toHaveBeenLastCalledWith(req);
        expect(res.statusCode).toBe(403);
        expect(res.end).toHaveBeenCalledOnce();
      }
    } finally { media.dispose(); model.dispose(); }
  });

  it("rejects a fake native auth service and retains legacy bind protection", () => {
    const handler = vi.fn();
    expect(() => guardRobotWebRoute({ host: "0.0.0.0" }, handler)).toThrow(/native DSH authentication/);
    expect(() => guardRobotWebRoute({ host: "127.0.0.1" }, handler, {} as RobotBrowserAuth)).toThrow(/requestRejection/);
    expect(() => guardRobotWebRoute({ host: "0.0.0.0" }, handler, undefined,
      { externalAuthAcknowledged: true, tlsTerminationAcknowledged: true })).not.toThrow();
  });
});
