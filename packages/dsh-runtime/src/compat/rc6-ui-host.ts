/**
 * Host-side DeepSeek Harness 0.2.2-rc.5 ABI facade.
 *
 * Downstream ClawSpine packages consume these public types through the
 * runtime package and never import the preview Host ABI directly.
 */
export type { Context } from "@deepseek-ai/cordis";
export { Schema } from "./rc6.js";
export type {
  ConnectionRpcHandler,
  HostConnectionHandle,
} from "@deepseek-ai/dsh-client-connection";
export type { ConnectionRpcResult as RpcResult } from "@deepseek-ai/dsh-client-connection";
export type {
  WebRoute,
  WebServer,
} from "@deepseek-ai/dsh-host-webserver";
