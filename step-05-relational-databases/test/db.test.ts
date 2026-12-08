import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOnly, withClient, withDatabaseErrors } from "../src/db";
import { asAdmin } from "./db-helpers";

// src/db.ts against the real test Postgres: how connections are opened, closed
// and broken, and what a tool sees when the database fails.

// How many connections other than the admin's are open to this file's database.
async function openConnections(): Promise<number> {
  const database = new URL(env.DATABASE_URL).pathname.slice(1);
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

describe("readOnly", () => {
  it("allows reading", async () => {
    const rows = await readOnly(async (client) => (await client.query("SELECT 1 AS one")).rows);
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("makes the database refuse a write, and keeps nothing", async () => {
    await withClient((client) => client.query("CREATE TABLE guard_check (id integer)"));

    await expect(readOnly((client) => client.query("INSERT INTO guard_check VALUES (1)"))).rejects.toThrow(
      /read-only transaction/,
    );
    await expect(readOnly((client) => client.query("CREATE TABLE sneaky (id integer)"))).rejects.toThrow(
      /read-only transaction/,
    );

    const { rows } = await withClient((client) => client.query("SELECT count(*)::int AS n FROM guard_check"));
    expect(rows[0].n).toBe(0);
    expect(await openConnections()).toBe(0);
  });

  it("stops a statement that runs too long", async () => {
    await expect(readOnly((client) => client.query("SELECT pg_sleep(30)"))).rejects.toThrow(/statement timeout/);
  }, 15_000);
});

describe("withDatabaseErrors", () => {
  const ctx = {
    http: { authInfo: { token: "", clientId: "t", scopes: [], extra: { userId: "u1", orgId: "o1", role: "member" } } },
  };

  it("passes the caller from the verified identity to the handler", async () => {
    const tool = withDatabaseErrors("read sales", async (_args: {}, caller) => caller);
    expect(await tool({}, ctx)).toEqual({ userId: "u1", orgId: "o1", role: "member" });
  });

  it("returns a clear tool error, and no internals, when the database is unreachable", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const saved = env.DATABASE_URL;
    // Nothing listens on port 1.
    env.DATABASE_URL = "postgres://postgres:secret-password@127.0.0.1:1/postgres";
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
      env.DATABASE_URL = saved;
    }
  });
});
