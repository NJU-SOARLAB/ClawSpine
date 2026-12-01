import type { HostConnectionHandle, WebRoute, WebServer } from "@clawspine/dsh-runtime/compat/ui-host";

export type RobotBrowserAuth = Pick<HostConnectionHandle, "requestRejection">;

/** Plugin routes are outside /api. Reuse DSH's native cookie and Host/Origin
 * fence instead of inventing a robot login or pretending HTTP is TLS. */
export function guardRobotWebRoute(
  webServer: Pick<WebServer, "host">,
  handler: WebRoute["handler"],
  connection?: RobotBrowserAuth,
  legacy: { externalAuthAcknowledged?: boolean; tlsTerminationAcknowledged?: boolean } = {},
): WebRoute["handler"] {
  if (connection !== undefined && typeof connection.requestRejection !== "function") {
    throw new Error("Robot Web routes require the native DSH requestRejection API");
  }
  if (connection === undefined && webServer.host !== "127.0.0.1"
    && (legacy.externalAuthAcknowledged !== true || legacy.tlsTerminationAcknowledged !== true)) {
    throw new Error("Robot Web routes require native DSH authentication, or legacy external auth and TLS acknowledgements");
  }
  return (req, res) => {
    const rejection = connection?.requestRejection(req);
    if (rejection !== undefined) {
      res.statusCode = rejection;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Length", "0");
      res.end();
      return;
    }
    return handler(req, res);
  };
}
