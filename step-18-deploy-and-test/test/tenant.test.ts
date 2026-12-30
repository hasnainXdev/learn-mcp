import { describe, expect, it } from "vitest";
import { tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";

// The helpers every later step uses to name KV keys, Durable Objects and the
// messages that carry a company into background work. Pure functions, so these
// are plain unit tests.

const acme = { orgId: "acme-1", userId: "user_42", requestId: "req-1" };
const globex = { orgId: "globex-2", userId: "user_42", requestId: "req-2" };

describe("tenantKey", () => {
  it("starts with the company, then the parts", () => {
    expect(tenantKey(acme, "settings")).toBe("org:acme-1:settings");
    expect(tenantKey(acme, "note", "17")).toBe("org:acme-1:note:17");
  });

  it("gives two companies different keys for the same name", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey(globex, "settings"));
  });

  it("needs at least one part, so a bare company is never a data key", () => {
    expect(() => tenantKey(acme)).toThrow(/after the company/);
  });

  it("refuses empty parts and the separator, so no two part lists share a key", () => {
    expect(() => tenantKey(acme, "")).toThrow(/non-empty/);
    expect(() => tenantKey(acme, "a:b")).toThrow(/':'/);
  });

  it("cannot be steered into another company's keys by a part", () => {
    // The company prefix is fixed before any part is added, and a part cannot
    // contain the separator, so "org:globex-2:settings" is unreachable from acme.
    expect(() => tenantKey(acme, "x:org:globex-2:settings")).toThrow();
    expect(tenantKey(acme, "../globex-2")).toMatch(/^org:acme-1:/);
  });

  it("refuses a company id the database would have refused", () => {
    for (const orgId of ["", "has space", "a:b", "x".repeat(65), "o'rg", "org/1"]) {
      expect(() => tenantKey({ orgId }, "settings"), JSON.stringify(orgId)).toThrow(/not a valid id/);
    }
  });
});

describe("tenantObjectName", () => {
  it("names per-person state org:<company>:user:<user>", () => {
    expect(tenantObjectName(acme)).toBe("org:acme-1:user:user_42");
  });

  it("names company-wide state from the company alone", () => {
    expect(tenantObjectName(acme, "company")).toBe("org:acme-1");
  });

  it("never gives two companies, or two people, the same object", () => {
    // The same user id in two companies is two different objects.
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName(globex));
    expect(tenantObjectName(acme)).not.toBe(tenantObjectName({ ...acme, userId: "user_43" }));
    expect(tenantObjectName(acme, "company")).not.toBe(tenantObjectName(acme));
  });

  it("refuses ids that are not valid", () => {
    expect(() => tenantObjectName({ orgId: "acme-1", userId: "a:b" })).toThrow(/not a valid id/);
    expect(() => tenantObjectName({ orgId: "", userId: "u" })).toThrow(/not a valid id/);
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, the person and the request, and nothing else", () => {
    // The caller's role and tier are left out on purpose: a handler must look
    // them up again when it runs, not trust what they were when the work began.
    const full = { ...acme, role: "admin", tier: "shared" };
    expect(tenantEnvelope(full)).toEqual({ orgId: "acme-1", userId: "user_42", requestId: "req-1" });
  });

  it("refuses to be built from an invalid company or user", () => {
    expect(() => tenantEnvelope({ ...acme, orgId: "bad org" })).toThrow(/not a valid id/);
    expect(() => tenantEnvelope({ ...acme, userId: "" })).toThrow(/not a valid id/);
  });
});
