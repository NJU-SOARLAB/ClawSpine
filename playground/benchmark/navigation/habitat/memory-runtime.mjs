/** Launch the memory code in this frozen source overlay, not the dependency tree. */
import { fileURLToPath } from 'node:url';
import { accessSync, constants } from 'node:fs';

export function memoryGatewayArguments(configPath) {
  const gateway = fileURLToPath(new URL('../memory/socket_gateway.py', import.meta.url));
  accessSync(gateway, constants.R_OK);
  return [gateway, '--config', configPath];
}
