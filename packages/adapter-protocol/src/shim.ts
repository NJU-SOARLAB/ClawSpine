import type { CapabilityDescriptor, ProtocolMessageV2 } from "./types.js";
import type { ProtocolCodec, WireData } from "./codec.js";

/**
 * Boundary for legacy transports such as Protocol v1.
 *
 * No v1 message names or data model leak into Protocol v2. A compatibility
 * package may implement this interface and translate both directions. The v2
 * client selects the shim only after capability/version negotiation.
 */
export interface LegacyProtocolShim extends ProtocolCodec {
  readonly protocolVersion: string;
  readonly advertisedCapabilities: readonly CapabilityDescriptor[];
  encode(message: ProtocolMessageV2): string | Uint8Array;
  decode(data: WireData): ProtocolMessageV2;
}

export function indexProtocolShims(
  shims: readonly LegacyProtocolShim[],
): ReadonlyMap<string, LegacyProtocolShim> {
  const result = new Map<string, LegacyProtocolShim>();
  for (const shim of shims) {
    if (result.has(shim.protocolVersion)) {
      throw new Error(`duplicate protocol shim for ${shim.protocolVersion}`);
    }
    result.set(shim.protocolVersion, shim);
  }
  return result;
}
