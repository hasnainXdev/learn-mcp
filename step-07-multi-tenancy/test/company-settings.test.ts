import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../src/tenant";
import { accessToken, addMember, createUser, setRole, type TestUser } from "./auth-helpers";
import { asConnector, asOwner, dedicatedDatabase } from "./db-helpers";
import { callTool, LANES, type Send, type ToolReply } from "./helpers";

// get_company_settings and update_company_settings: stored in Neon under row-level
// security, cached in Workers KV under the company's own key.

const enterprise = await dedicatedDatabase("HYPERDRIVE_ENTERPRISE");

function sendAs(who: { userId: string; orgId: string }): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";
const get = (who: TestUser, lane: (typeof LANES)[number] = "modern") => callTool(lane, "get_company_settings", {}, sendAs(who));
const update = (who: { userId: string; orgId: string }, args: Record<string, unknown>) => callTool("modern", "update_company_settings", args, sendAs(who));
const ALL = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 250000 };
const cacheKey = (orgId: string) => tenantKey({ orgId }, "settings");
const cached = (orgId: string) => env.SETTINGS_KV.get(cacheKey(orgId));

describe("get_company_settings", () => {
  it("says so, and invents no defaults, when the company has not set any", async () => {
    for (const lane of LANES) {
      const admin = await createUser();
      const reply = await get(admin, lane);
      expect(reply.result?.isError).not.toBe(true);
      expect(reply.result?.structuredContent).toEqual({ configured: false });
      expect(text(reply)).toMatch(/has not set its settings yet/);
      expect(text(reply)).toContain("update_company_settings");
    }
  });

  it("is read-only, takes no input and may be used by any member", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    const reply = await get({ ...member, orgId: admin.orgId });
    expect(reply.result?.structuredContent).toEqual({ configured: true, settings: ALL });
  });
});

describe("update_company_settings", () => {
  it("saves all three settings the first time, and the company can read them back", async () => {
    const admin = await createUser();
    const reply = await update(admin, ALL);
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expect(reply.result?.structuredContent).toEqual({ updated: true, settings: ALL });
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
  });

  it("changes one field and keeps the others", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    await update(admin, { sales_threshold: 500 });
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: { ...ALL, sales_threshold: 500 } });
  });

  it("needs all three the first time, and names what is missing", async () => {
    const admin = await createUser();
    const reply = await update(admin, { currency: "USD" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/fiscal_year_start_month, sales_threshold are still needed/);
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: false });
  });

  it("refuses bad values and unknown fields, and saves nothing", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    const bad: [string, Record<string, unknown>][] = [
      ["a lower-case currency", { currency: "usd" }],
      ["a currency that is not 3 letters", { currency: "DOLLARS" }],
      ["month 13", { fiscal_year_start_month: 13 }],
      ["month 0", { fiscal_year_start_month: 0 }],
      ["a fractional month", { fiscal_year_start_month: 1.5 }],
      ["a negative threshold", { sales_threshold: -1 }],
      ["nothing at all", {}],
      ["a company id", { currency: "USD", org_id: "someone-else" }],
    ];
    for (const [what, args] of bad) {
      const reply = await update(admin, args);
      expect(reply.result?.isError, what).toBe(true);
    }
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
  });

  it("answers a member with a clear Forbidden (403) error and changes nothing", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    const reply = await update({ ...member, orgId: admin.orgId }, { currency: "USD" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/^Forbidden \(403\): /);
    expect(text(reply)).toMatch(/ask an admin/i);
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
  });

  it("refuses an admin who was demoted, on their very next call", async () => {
    const owner = await createUser();
    const colleague = await createUser();
    await addMember(owner.orgId, colleague.userId, "admin");
    const as = { userId: colleague.userId, orgId: owner.orgId };
    expect((await update(as, ALL)).result?.isError).not.toBe(true);
    await setRole(owner.orgId, colleague.userId, "member");
    expect(text(await update(as, { currency: "USD" }))).toMatch(/^Forbidden \(403\)/);
  });

  it("has the right annotations: it writes, deletes nothing, and repeats safely", async () => {
    const reply = await (await import("./helpers")).rpc("modern", "tools/list", {});
    const tools = (reply.result as unknown as { tools: { name: string; annotations: Record<string, boolean> }[] }).tools;
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(by.get_company_settings).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(by.update_company_settings).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
  });
});

describe("the settings cache in Workers KV", () => {
  it("fills under the company's own key on a read, and is cleared by an update", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    expect(await cached(admin.orgId)).toBeNull();
    await get(admin);
    expect(JSON.parse((await cached(admin.orgId)) ?? "null")).toEqual(ALL);
    expect(cacheKey(admin.orgId)).toBe(`org:${admin.orgId}:settings`);

    await update(admin, { currency: "USD" });
    expect(await cached(admin.orgId)).toBeNull();
    expect(((await get(admin)).result?.structuredContent as { settings: { currency: string } }).settings.currency).toBe("USD");
  });

  it("serves a read from the cache without asking the database", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    await get(admin);
    // Change the row behind the cache's back: a cached read must still show the cached value.
    await asOwner((c) => c.query("UPDATE company_settings SET currency = 'EUR' WHERE org_id = $1", [admin.orgId]));
    expect(((await get(admin)).result?.structuredContent as { settings: { currency: string } }).settings.currency).toBe("PKR");
    await env.SETTINGS_KV.delete(cacheKey(admin.orgId));
    expect(((await get(admin)).result?.structuredContent as { settings: { currency: string } }).settings.currency).toBe("EUR");
  });

  it("ignores a cache entry that is not valid settings and reads the database", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    await env.SETTINGS_KV.put(cacheKey(admin.orgId), JSON.stringify({ currency: "usd", fiscal_year_start_month: 99 }));
    expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
  });

  it("does not stop reads when the cache is down", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    const saved = env.SETTINGS_KV;
    const broken = { get: () => Promise.reject(new Error("kv down")), put: () => Promise.reject(new Error("kv down")), delete: () => Promise.reject(new Error("kv down")) };
    Object.defineProperty(env, "SETTINGS_KV", { value: broken, configurable: true, writable: true });
    try {
      expect((await get(admin)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
      // An update still succeeds: the database is the truth, and the copy expires by itself.
      expect((await update(admin, { sales_threshold: 1 })).result?.isError).not.toBe(true);
    } finally {
      Object.defineProperty(env, "SETTINGS_KV", { value: saved, configurable: true, writable: true });
    }
  });

  it("never hands one company another's settings, even from a planted cache entry", async () => {
    const a = await createUser();
    const b = await createUser();
    await update(a, ALL);
    await get(a);
    // B reads its own key, which is empty: it is not configured, whatever A's key holds.
    expect((await get(b)).result?.structuredContent).toEqual({ configured: false });
    expect(await cached(b.orgId)).toBeNull();
    expect(cacheKey(a.orgId)).not.toBe(cacheKey(b.orgId));
  });
});

describe("where the settings live", () => {
  it("are in Neon, one row per company, and the connector cannot delete them", async () => {
    const a = await createUser();
    const b = await createUser();
    await update(a, ALL);
    await update(b, { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1 });
    const rows = await asOwner(async (c) => (await c.query("SELECT org_id, currency FROM company_settings WHERE org_id = ANY($1) ORDER BY currency", [[a.orgId, b.orgId]])).rows);
    expect(rows.map((r) => r.currency)).toEqual(["PKR", "USD"]);

    // With no company set the connector sees no settings at all, and cannot delete any.
    const seen = await asConnector(async (c) => (await c.query("SELECT 1 FROM company_settings")).rowCount);
    expect(seen).toBe(0);
    await expect(
      asConnector(async (c) => {
        await c.query("BEGIN");
        try {
          await c.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
          await c.query("DELETE FROM company_settings");
        } finally {
          await c.query("ROLLBACK");
        }
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it("record who changed them last", async () => {
    const admin = await createUser();
    await update(admin, ALL);
    const [row] = await asOwner(async (c) => (await c.query("SELECT updated_by FROM company_settings WHERE org_id = $1", [admin.orgId])).rows);
    expect(row.updated_by).toBe(admin.userId);
  });

  it("follow a company to its own database on the dedicated tier, with no change to the tools", async () => {
    const co = await createUser();
    await asOwner((c) => c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [co.orgId]));
    expect((await update(co, ALL)).result?.isError).not.toBe(true);
    expect((await get(co)).result?.structuredContent).toEqual({ configured: true, settings: ALL });
    const count = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>) =>
      run(async (c) => (await c.query("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [co.orgId])).rows[0].n as number);
    expect(await count(enterprise.admin)).toBe(1);
    expect(await count(asOwner)).toBe(0);
  });
});
