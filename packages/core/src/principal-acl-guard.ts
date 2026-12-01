import type {
  Invocation,
  Principal,
  PrincipalId,
  RobotId,
  SafetyDecision,
  ToolClassification,
  ToolDescriptor,
  ToolExecutionGuard,
  ToolName,
} from "./types.js";

export interface TrustedPrincipalDefinition {
  readonly id: PrincipalId;
  readonly kind: Principal["kind"];
  /** Roles resolved by authentication/configuration at the server boundary. */
  readonly roles: readonly string[];
}

export interface PrincipalAclGrant {
  /** At least one of principalIds or roles is required. `*` matches any value. */
  readonly principalIds?: readonly (PrincipalId | "*")[];
  readonly roles?: readonly (string | "*")[];
  readonly robotIds: readonly (RobotId | "*")[];
  readonly toolNames: readonly (ToolName | "*")[];
  readonly classifications: readonly ToolClassification[];
}

export interface PrincipalAclGuardOptions {
  readonly trustedPrincipals: readonly TrustedPrincipalDefinition[];
  readonly grants: readonly PrincipalAclGrant[];
}

interface NormalizedPrincipal {
  readonly id: PrincipalId;
  readonly kind: Principal["kind"];
  readonly roles: ReadonlySet<string>;
}

interface NormalizedGrant {
  readonly principalIds?: ReadonlySet<string>;
  readonly roles?: ReadonlySet<string>;
  readonly robotIds: ReadonlySet<string>;
  readonly toolNames: ReadonlySet<string>;
  readonly classifications: ReadonlySet<ToolClassification>;
}

/**
 * Fail-closed ACL for the sole tool execution pipeline.
 *
 * The invocation principal must exactly match a principal established by the
 * server. A wire client therefore cannot gain access by adding a role. Tool
 * priority is deliberately not consulted: it affects arbitration order only,
 * never authorization.
 */
export class PrincipalAclGuard implements ToolExecutionGuard {
  readonly name = "principal-acl";
  readonly #principals = new Map<PrincipalId, NormalizedPrincipal>();
  readonly #grants: readonly NormalizedGrant[];

  constructor(options: PrincipalAclGuardOptions) {
    for (const principal of options.trustedPrincipals) {
      assertNonEmpty(principal.id, "trusted principal id");
      if (principal.kind !== "user" && principal.kind !== "agent" && principal.kind !== "service") {
        throw new Error(`Trusted principal '${principal.id}' has an invalid kind`);
      }
      if (this.#principals.has(principal.id)) {
        throw new Error(`Trusted principal '${principal.id}' is declared more than once`);
      }
      this.#principals.set(principal.id, {
        id: principal.id,
        kind: principal.kind,
        roles: normalizeValues(principal.roles, `roles for trusted principal '${principal.id}'`, false),
      });
    }
    this.#grants = Object.freeze(options.grants.map(normalizeGrant));
  }

  evaluate(invocation: Invocation, tool: ToolDescriptor): SafetyDecision {
    if (invocation.toolName !== tool.name) {
      return deny("Invocation tool does not match the registered tool descriptor");
    }

    const trusted = this.#principals.get(invocation.principal.id);
    if (trusted === undefined) {
      return deny(`Principal '${invocation.principal.id}' is not established by the server`);
    }
    if (
      invocation.principal.kind !== trusted.kind ||
      !sameSet(normalizeRuntimeRoles(invocation.principal.roles), trusted.roles)
    ) {
      return deny(`Principal '${invocation.principal.id}' does not match the server-established identity`);
    }

    for (const grant of this.#grants) {
      if (!matchesIdentity(grant, trusted)) continue;
      if (!matches(grant.robotIds, invocation.robotId)) continue;
      if (!matches(grant.toolNames, tool.name)) continue;
      if (!grant.classifications.has(tool.classification)) continue;
      return { allowed: true };
    }
    return deny(
      `Principal '${trusted.id}' is not authorized for ${tool.classification} tool '${tool.name}' on robot '${invocation.robotId}'`,
    );
  }
}

function normalizeGrant(grant: PrincipalAclGrant, index: number): NormalizedGrant {
  if (grant.principalIds === undefined && grant.roles === undefined) {
    throw new Error(`ACL grant ${index} must select principalIds, roles, or both`);
  }
  return {
    ...(grant.principalIds === undefined
      ? {}
      : { principalIds: normalizeValues(grant.principalIds, `principalIds for ACL grant ${index}`) }),
    ...(grant.roles === undefined
      ? {}
      : { roles: normalizeValues(grant.roles, `roles for ACL grant ${index}`) }),
    robotIds: normalizeValues(grant.robotIds, `robotIds for ACL grant ${index}`),
    toolNames: normalizeValues(grant.toolNames, `toolNames for ACL grant ${index}`),
    classifications: normalizeClassifications(grant.classifications, index),
  };
}

function normalizeValues(
  values: readonly string[],
  label: string,
  requireValue = true,
): ReadonlySet<string> {
  if (requireValue && values.length === 0) throw new Error(`${label} must not be empty`);
  const normalized = new Set<string>();
  for (const value of values) {
    assertNonEmpty(value, label);
    normalized.add(value);
  }
  return normalized;
}

function normalizeClassifications(
  values: readonly ToolClassification[],
  index: number,
): ReadonlySet<ToolClassification> {
  if (values.length === 0) {
    throw new Error(`classifications for ACL grant ${index} must not be empty`);
  }
  const normalized = new Set<ToolClassification>();
  for (const value of values) {
    if (value !== "read" && value !== "actuate" && value !== "idle" && value !== "emergency") {
      throw new Error(`Unknown classification '${String(value)}' in ACL grant ${index}`);
    }
    normalized.add(value);
  }
  return normalized;
}

function normalizeRuntimeRoles(roles: readonly string[]): ReadonlySet<string> | undefined {
  const normalized = new Set<string>();
  for (const role of roles) {
    if (typeof role !== "string" || role.trim() === "") return undefined;
    normalized.add(role);
  }
  return normalized;
}

function matchesIdentity(grant: NormalizedGrant, principal: NormalizedPrincipal): boolean {
  if (grant.principalIds !== undefined && !matches(grant.principalIds, principal.id)) return false;
  if (grant.roles !== undefined && !matchesAny(grant.roles, principal.roles)) return false;
  return true;
}

function matches(allowlist: ReadonlySet<string>, value: string): boolean {
  return allowlist.has("*") || allowlist.has(value);
}

function matchesAny(allowlist: ReadonlySet<string>, values: ReadonlySet<string>): boolean {
  if (allowlist.has("*")) return true;
  for (const value of values) {
    if (allowlist.has(value)) return true;
  }
  return false;
}

function sameSet(
  left: ReadonlySet<string> | undefined,
  right: ReadonlySet<string>,
): boolean {
  if (left === undefined || left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function assertNonEmpty(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must contain only non-empty strings`);
  }
}

function deny(reason: string): SafetyDecision {
  return { allowed: false, reason };
}
