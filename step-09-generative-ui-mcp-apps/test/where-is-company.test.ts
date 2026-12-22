import { describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { companyFootprint } from "../scripts/where-lib.ts";
import { asOwner, dedicatedDatabase } from "./db-helpers";

// The check a person runs after trying the deployed server: which database holds a company's rows.

const enterprise = await dedicatedDatabase("HYPERDRIVE_ENTERPRISE");

describe("companyFootprint", () => {
  it("counts a company's rows in the database that holds them, and none in the other", async () => {
    await asOwner((c) => seedCompany(c, "where-shared"));
    await enterprise.admin((c) => seedCompany(c, "where-dedicated"));
    await asOwner((c) => c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ('where-dedicated', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"));

    const here = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>, org: string) => run((c) => companyFootprint(c, org));
    const sharedInShared = await here(asOwner, "where-shared");
    const sharedInDedicated = await here(enterprise.admin, "where-shared");
    const dedicatedInDedicated = await here(enterprise.admin, "where-dedicated");
    const dedicatedInShared = await here(asOwner, "where-dedicated");

    expect(sharedInShared.orders).toBe(120);
    expect(sharedInShared.latestOrderId).not.toBeNull();
    expect(sharedInDedicated.orders).toBe(0);
    expect(sharedInDedicated.latestOrderId).toBeNull();
    expect(dedicatedInDedicated.orders).toBe(120);
    expect(dedicatedInShared.orders).toBe(0);
    // The tenants row is in the shared database only.
    expect(dedicatedInShared.tenantRow).toEqual({ tier: "dedicated", database_binding: "HYPERDRIVE_ENTERPRISE" });
    expect(dedicatedInDedicated.tenantRow).toBeNull();
  });

  it("changes nothing: it only reads", async () => {
    const before = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number);
    await asOwner((c) => companyFootprint(c, "where-shared"));
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number)).toBe(before);
  });
});
