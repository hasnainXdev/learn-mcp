import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeDatabaseError, forTenant, withClient, withDatabaseErrors } from "../src/db";
import { SET_TENANT_SQL } from "../src/tenant";
import { asAdmin, asOwner, callerFor } from "./db-helpers";

// src/db.ts against the real test Postgres: how connections are opened, closed
// and broken, and what a tool sees when the database fails.

// How many connections other than the admin's are open to this file's database.
async function openConnections(): Promise<number> {
  const database = new URL(env.HYPERDRIVE.connectionString).pathname.slice(1);
  return asAdmin(async (admin) => {
    const { rows } = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [database],
    );
    return rows[0].n as number;
  });
}

afterEach(() => vi.restoreAllMocks());

describe("withClient", () => {
  it("runs a query and closes the connection afterwards", async () => {
    const answer = await withClient(async (client) => (await client.query("SELECT 40 + 2 AS answer")).rows[0].answer);

    expect(answer).toBe(42);
    expect(await openConnections()).toBe(0);
  });

  it("closes the connection when the work throws", async () => {
    await expect(withClient((client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    expect(await openConnections()).toBe(0);
  });

  it("logs a dropped connection and rejects the query instead of crashing", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(
      withClient(async (client) => {
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        // Kill this connection from outside, as a restart or an idle timeout would.
        await asAdmin((admin) => admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]));
        // While the connection sits idle, Postgres's goodbye arrives as an "error"
        // event on the client. Without our listener that is an unhandled error.
        await vi.waitFor(() =>
          expect(logged).toHaveBeenCalledWith("postgres: connection error:", expect.any(String)),
        );
        await client.query("SELECT 1");
      }),
    ).rejects.toThrow();
  });
});

describe("forTenant: a read-only transaction for one company", () => {
  const ctx = callerFor("read-company");

  it("allows reading", async () => {
    const rows = await forTenant(ctx, async (client) => (await client.query("SELECT 1 AS one")).rows);
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("makes the database refuse a write, and keeps nothing", async () => {
    // The owner makes the table and gives the connector full rights on it, so the
    // only thing that can stop the connector's INSERT is the read-only transaction.
    await asOwner(async (owner) => {
      await owner.query("CREATE TABLE guard_check (id integer)");
      await owner.query("GRANT ALL ON guard_check TO stockroom_app");
    });

    await expect(forTenant(ctx, (client) => client.query("INSERT INTO guard_check VALUES (1)"))).rejects.toThrow(
      /read-only transaction/,
    );
    await expect(forTenant(ctx, (client) => client.query("CREATE TABLE sneaky (id integer)"))).rejects.toThrow(
      /read-only transaction/,
    );

    const { rows } = await forTenant(ctx, (client) => client.query("SELECT count(*)::int AS n FROM guard_check"));
    expect(rows[0].n).toBe(0);
    expect(await openConnections()).toBe(0);
  });

  it("stops a statement that runs too long", async () => {
    await expect(forTenant(ctx, (client) => client.query("SELECT pg_sleep(30)"))).rejects.toThrow(/statement timeout/);
  }, 15_000);
});

describe("forTenant: the company", () => {
  it("is the verified caller's company, set for the transaction", async () => {
    const seen = await forTenant(callerFor("acme-1"), async (client, caller) => ({
      setting: (await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v as string,
      caller,
    }));
    expect(seen.setting).toBe("acme-1");
    expect(seen.caller).toEqual({ userId: "test-user", orgId: "acme-1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "test-request" });
  });

  it("passes the company as a parameter, so text that looks like SQL is only text", async () => {
    const nasty = "x'; DROP TABLE orders; --";
    const seen = await forTenant(callerFor(nasty), async (client) => (await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v);
    expect(seen).toBe(nasty);
    expect(await asOwner(async (c) => (await c.query("SELECT to_regclass('orders') IS NOT NULL AS there")).rows[0].there)).toBe(true);
  });

  it("is forgotten when the transaction ends, so a pooled connection never carries it over", async () => {
    // One connection used twice, as a pool would: what the first transaction set
    // must not be there for the second.
    await withClient(async (client) => {
      await client.query("BEGIN");
      await client.query(SET_TENANT_SQL, ["first-company"]);
      expect((await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v).toBe("first-company");
      await client.query("COMMIT");

      const after = (await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
      // Postgres reports a setting that was made and has ended as an empty string, or NULL.
      expect(after === null || after === "").toBe(true);
    });
  });

  it("is set again, to the right company, on every call", async () => {
    const ask = (orgId: string) => forTenant(callerFor(orgId), async (client) => (await client.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v);
    expect(await Promise.all([ask("a"), ask("b"), ask("a"), ask("c")])).toEqual(["a", "b", "a", "c"]);
  });

  it("refuses to run without a verified identity", async () => {
    await expect(forTenant({}, async () => "ran")).rejects.toThrow(/no verified identity/);
    await expect(forTenant({ http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { userId: "u" } } } }, async () => "ran")).rejects.toThrow(/no verified identity/);
  });
});

describe("forTenant: a transaction that may write", () => {
  const ctx = callerFor("write-company");

  it("saves everything when it returns, and nothing when it throws", async () => {
    await asOwner(async (owner) => {
      await owner.query("CREATE TABLE rw_check (id integer PRIMARY KEY)");
      await owner.query("GRANT ALL ON rw_check TO stockroom_app");
    });

    await forTenant(ctx, (client) => client.query("INSERT INTO rw_check VALUES (1)"), { write: true });

    // The second insert is kept only if the whole call succeeds. It does not.
    await expect(
      forTenant(
        ctx,
        async (client) => {
          await client.query("INSERT INTO rw_check VALUES (2)");
          throw new Error("changed my mind");
        },
        { write: true },
      ),
    ).rejects.toThrow("changed my mind");
    // A failing statement rolls back the earlier ones too.
    await expect(
      forTenant(
        ctx,
        async (client) => {
          await client.query("INSERT INTO rw_check VALUES (3)");
          await client.query("INSERT INTO rw_check VALUES (1)");
        },
        { write: true },
      ),
    ).rejects.toThrow(/duplicate key/);

    const { rows } = await forTenant(ctx, (client) => client.query("SELECT id FROM rw_check ORDER BY id"));
    expect(rows.map((r) => r.id)).toEqual([1]);
    expect(await openConnections()).toBe(0);
  });
});

describe("what a database failure writes to the logs", () => {
  it("names the kind of failure and never the row", async () => {
    // A check violation's "detail" holds the whole failing row, a duplicate key's holds the value.
    await asOwner((c) => c.query("CREATE TABLE leaky (name text PRIMARY KEY, secret text CHECK (secret <> 'forbidden'))"));
    await asOwner((c) => c.query("GRANT ALL ON leaky TO stockroom_app"));

    const raw = await forTenant(callerFor("log-company"), (client) => client.query("INSERT INTO leaky VALUES ('ROW-MARKER-NAME', 'forbidden')"), { write: true }).catch((e) => e);
    // The driver's own error does carry the row: that is exactly what must not be logged.
    expect(`${(raw as { detail?: string }).detail} ${(raw as Error).message}`).toContain("ROW-MARKER-NAME");

    const described = describeDatabaseError(raw);
    expect(described).toContain("code=23514");
    expect(described).toContain("constraint=leaky_secret_check");
    expect(described).not.toContain("ROW-MARKER-NAME");
    expect(described).not.toContain("forbidden");
  });

  it("is what the tool wrapper logs, with the row in neither the log nor the reply", async () => {
    await asOwner((c) => c.query("CREATE TABLE leaky2 (name text PRIMARY KEY)"));
    await asOwner((c) => c.query("GRANT ALL ON leaky2 TO stockroom_app"));
    await asOwner((c) => c.query("INSERT INTO leaky2 VALUES ('DUP-MARKER-VALUE')"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const tool = withDatabaseErrors("save the row", (_args: {}, _caller, ctx) =>
      forTenant(ctx, (client) => client.query("INSERT INTO leaky2 VALUES ('DUP-MARKER-VALUE')"), { write: true }),
    );
    const reply = await tool({}, callerFor("log-company"));

    expect(reply).toMatchObject({ isError: true });
    expect(logged).toHaveBeenCalled();
    const everything = JSON.stringify([logged.mock.calls, reply]);
    expect(everything).toContain("code=23505");
    expect(everything).not.toContain("DUP-MARKER-VALUE");
  });

  it("keeps the message of a failure that has no Postgres code, and never the address", async () => {
    expect(describeDatabaseError(new Error("Connection terminated unexpectedly"))).toBe("Error Connection terminated unexpectedly");
    expect(describeDatabaseError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }))).toBe("Error code=ECONNREFUSED");
    expect(describeDatabaseError("not an error")).toBe("unknown error");
  });
});

describe("withDatabaseErrors", () => {
  const ctx = {
    http: { authInfo: { token: "", clientId: "t", scopes: [], extra: { userId: "u1", orgId: "o1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "r1" } } },
  };

  it("passes the caller from the verified identity to the handler", async () => {
    const tool = withDatabaseErrors("read sales", async (_args: {}, caller) => caller);
    expect(await tool({}, ctx)).toEqual({ userId: "u1", orgId: "o1", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "r1" });
  });

  it("returns a clear tool error, and no internals, when the database is unreachable", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const saved = env.HYPERDRIVE;
    // Nothing listens on port 1.
    Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: "postgres://postgres:secret-password@127.0.0.1:1/postgres" }, configurable: true, writable: true });
    try {
      const tool = withDatabaseErrors("read sales", (_args: {}) => withClient((client) => client.query("SELECT 1")));
      const result = await tool({}, ctx);

      expect(result).toMatchObject({ isError: true });
      const text = JSON.stringify(result);
      expect(text).toContain("Could not read sales");
      expect(text).not.toContain("secret-password");
      expect(text).not.toContain("127.0.0.1");
      // The real error went to the logs.
      expect(logged).toHaveBeenCalled();
    } finally {
      Object.defineProperty(env, "HYPERDRIVE", { value: saved, configurable: true, writable: true });
    }
  });
});
