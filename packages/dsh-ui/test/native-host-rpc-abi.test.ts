import { Context } from "@deepseek-ai/cordis";
import { HostConnectionService } from "@deepseek-ai/dsh-client-connection";
import WebServer from "@deepseek-ai/dsh-host-webserver";
import type { WebRoute } from "@clawspine/dsh-runtime/compat/ui-host";
import { describe, expect, it } from "vitest";

describe("native Host Connection carrier lifecycle", () => {
  it("serves a real authenticated native POST channel over the actual isolated HTTP service", async () => {
    const root = new Context();
    const web = root.isolate("webServer");
    try {
      await web.plugin(WebServer, { host: "127.0.0.1", port: 0 });
      await root.plugin({ name: "connection-without-http", apply(ctx: Context) {
        new HostConnectionService(ctx, [], { isAuthenticated: () => true } as never);
      } });
      const consumer = await web.plugin({ name: "custom-channel-over-real-http", inject: ["connection", "webServer"], apply(ctx: Context) {
        ctx.connection.rpc.handle("/clawspine-test", async (endpoint, payload) => ({ ok: true, value: { endpoint, payload } }));
      } });
      const origin = `http://127.0.0.1:${web.webServer.port}`;
      let result: Response | undefined;
      await expect.poll(async () => {
        result = await fetch(`${origin}/clawspine-test/agents/list`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "client-request", rpcId: "test-http", method: "agents/list", payload: {} }),
        });
        return result.status;
      }).toBe(200);
      expect(await result!.json()).toEqual({ type: "server-response", rpcId: "test-http", result: { ok: true, value: { endpoint: "agents/list", payload: {} } } });
      await consumer.dispose();
      expect((await fetch(`${origin}/clawspine-test/agents/list`)).status).toBe(404);
    } finally {
      await root.fiber.dispose();
    }
  });

  it("registers a caller-owned RPC route through the optional HTTP carrier without bypassing Cordis injection", async () => {
    const root = new Context();
    const routes = new Map<string, WebRoute>();
    const webServer = {
      register(route: WebRoute) { routes.set(route.path, route); return () => { routes.delete(route.path); }; },
    };
    const disposeCarrier = root.provide("webServer", webServer as never);
    try {
      await root.plugin({
        name: "carrier-neutral-connection",
        apply(ctx: Context) {
          new HostConnectionService(ctx, [], {
            isAuthenticated: () => false,
            authenticateApi: () => undefined,
            authorizeIndex: () => false,
            authenticatedUrl: (url: string) => url,
          } as never);
        },
      });
      const consumer = await root.plugin({
        name: "robot-ui-rpc-owner",
        inject: ["connection", "webServer"],
        apply(ctx: Context) {
          ctx.connection.rpc.handle("/clawspine-test", async () => ({ ok: true, value: {} }));
        },
      });
      await expect.poll(() => routes.has("/clawspine-test")).toBe(true);
      let status: number | undefined;
      await routes.get("/clawspine-test")!.handler(
        { headers: { host: "127.0.0.1" } } as never,
        { writeHead(code: number) { status = code; }, end() {} } as never,
      );
      expect(status).toBe(401);
      await disposeCarrier();
      await expect.poll(() => routes.has("/clawspine-test")).toBe(false);
      root.provide("webServer", webServer as never);
      await expect.poll(() => routes.has("/clawspine-test")).toBe(true);
      await consumer.dispose();
      await expect.poll(() => routes.has("/clawspine-test")).toBe(false);
    } finally {
      await root.fiber.dispose();
    }
  });
});
