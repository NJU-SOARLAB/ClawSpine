import { describe, expect, it } from "vitest";

import { PrincipalAclGuard } from "../src/index.js";
import { descriptor, invocation } from "./helpers.js";

function guard() {
  return new PrincipalAclGuard({
    trustedPrincipals: [
      { id: "principal-1", kind: "service", roles: ["robot-operator"] },
      { id: "safety-agent", kind: "agent", roles: ["safety"] },
    ],
    grants: [
      {
        principalIds: ["principal-1"],
        roles: ["robot-operator"],
        robotIds: ["robot-1"],
        toolNames: ["move", "camera.read"],
        classifications: ["actuate", "read"],
      },
      {
        roles: ["safety"],
        robotIds: ["*"],
        toolNames: ["emergency.stop", "stand"],
        classifications: ["emergency", "idle"],
      },
    ],
  });
}

describe("PrincipalAclGuard", () => {
  it("allows only a matching server-established identity and complete grant", () => {
    const subject = guard();
    expect(subject.evaluate(invocation("one"), descriptor()).allowed).toBe(true);

    expect(subject.evaluate(
      { ...invocation("two"), robotId: "robot-2" },
      descriptor(),
    )).toMatchObject({ allowed: false });
    expect(subject.evaluate(
      invocation("three", "unknown"),
      descriptor({ name: "unknown" }),
    )).toMatchObject({ allowed: false });
    expect(subject.evaluate(
      invocation("four", "move"),
      descriptor({ classification: "emergency" }),
    )).toMatchObject({ allowed: false });
  });

  it("fails closed for unknown or spoofed principals", () => {
    const subject = guard();
    expect(subject.evaluate({
      ...invocation("unknown"),
      principal: { id: "unknown", kind: "service", roles: ["robot-operator"] },
    }, descriptor())).toMatchObject({ allowed: false });

    for (const principal of [
      { id: "principal-1", kind: "agent" as const, roles: ["robot-operator"] },
      { id: "principal-1", kind: "service" as const, roles: ["admin", "robot-operator"] },
      { id: "principal-1", kind: "service" as const, roles: [] },
    ]) {
      expect(subject.evaluate({ ...invocation("spoof"), principal }, descriptor()))
        .toMatchObject({ allowed: false });
    }
  });

  it("does not turn priority into authorization", () => {
    const subject = guard();
    const unauthorized = {
      ...invocation("priority"),
      principal: { id: "safety-agent", kind: "agent" as const, roles: ["safety"] },
    };
    for (const priorityTier of ["emergency", "safety", "mission", "background"] as const) {
      expect(subject.evaluate(
        { ...unauthorized, priorityTier },
        descriptor(),
      )).toMatchObject({ allowed: false });
    }
  });

  it("requires the invocation and registered descriptor to identify the same tool", () => {
    expect(guard().evaluate(
      invocation("mismatch", "move"),
      descriptor({ name: "camera.read", classification: "read" }),
    )).toMatchObject({ allowed: false });
  });

  it("rejects ambiguous or empty policy configuration", () => {
    expect(() => new PrincipalAclGuard({
      trustedPrincipals: [
        { id: "duplicate", kind: "service", roles: [] },
        { id: "duplicate", kind: "agent", roles: [] },
      ],
      grants: [],
    })).toThrow(/more than once/);
    expect(() => new PrincipalAclGuard({
      trustedPrincipals: [],
      grants: [{
        robotIds: ["*"],
        toolNames: ["*"],
        classifications: ["read"],
      }],
    })).toThrow(/must select/);
    expect(() => new PrincipalAclGuard({
      trustedPrincipals: [],
      grants: [{
        roles: ["reader"],
        robotIds: [],
        toolNames: ["*"],
        classifications: ["read"],
      }],
    })).toThrow(/must not be empty/);
  });
});
