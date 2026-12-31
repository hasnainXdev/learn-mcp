import { describe, expect, it } from "vitest";
import { securityProblems } from "../scripts/security-checks.ts";
import { SET_TENANT_SQL } from "../src/tenant";
import { asConnector, asOwner, scratchCopy } from "./db-helpers";

// The gaps row-level security leaves (book lesson 19.10), each one PLANTED in a
// throwaway copy of the database to show two things: that it really does leak, and
// that scripts/security-checks.ts (the same check `npm run db:check` runs on Neon)
// catches it. The copy of the migrated database holds only the demo company's
// sample year (120 orders), so a connector acting for any OTHER company must see none.

const OTHER_COMPANY = "someone-else";

type Copy = Awaited<ReturnType<typeof scratchCopy>>;
const problemsIn = (copy: Copy) => copy.admin((client) => securityProblems(client));

// As the connector for a company that owns none of the data in the copy.
const orderCountSeenBy = (copy: Copy, sql: string) =>
  copy.using(() =>
    asConnector(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query(SET_TENANT_SQL, [OTHER_COMPANY]);
        return (await client.query(sql)).rows[0].n as number;
      } finally {
        await client.query("ROLLBACK");
      }
    }),
  );

describe("the migrated database has none of the gaps", () => {
  it("passes every check", async () => {
    expect(await asOwner((client) => securityProblems(client))).toEqual([]);
  });
});

describe("SECURITY DEFINER functions", () => {
  it("run with their owner's rights, so they read around the policies; the check finds them", async () => {
    const copy = await scratchCopy();
    await copy.admin((client) => client.query("CREATE FUNCTION public.peek() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*) FROM orders $$"));

    // The leak: a company with no rows at all counts the demo company's orders.
    expect(await orderCountSeenBy(copy, "SELECT count(*)::int AS n FROM orders")).toBe(0);
    expect(await orderCountSeenBy(copy, "SELECT public.peek()::int AS n")).toBe(120);

    expect((await problemsIn(copy)).join("\n")).toMatch(/public\.peek: a SECURITY DEFINER function/);
  });

  it("are fine when they are SECURITY INVOKER, which is the default", async () => {
    const copy = await scratchCopy();
    await copy.admin((client) => client.query("CREATE FUNCTION public.peek() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM orders $$"));
    expect(await orderCountSeenBy(copy, "SELECT public.peek()::int AS n")).toBe(0);
    expect(await problemsIn(copy)).toEqual([]);
  });
});

describe("views", () => {
  it("an ordinary view reads as its owner, so it skips the policies; the check finds it", async () => {
    const copy = await scratchCopy();
    await copy.admin(async (client) => {
      await client.query("CREATE VIEW public.all_orders AS SELECT * FROM orders");
      await client.query("GRANT SELECT ON public.all_orders TO stockroom_app");
    });
    expect(await orderCountSeenBy(copy, "SELECT count(*)::int AS n FROM all_orders")).toBe(120); // the leak
    expect((await problemsIn(copy)).join("\n")).toMatch(/public\.all_orders: the connector can read a view that is not security_invoker/);
  });

  it("a security_invoker view reads as the caller, so the policies apply; the check lets it pass", async () => {
    const copy = await scratchCopy();
    await copy.admin(async (client) => {
      await client.query("CREATE VIEW public.my_orders WITH (security_invoker = true) AS SELECT * FROM orders");
      await client.query("GRANT SELECT ON public.my_orders TO stockroom_app");
    });
    expect(await orderCountSeenBy(copy, "SELECT count(*)::int AS n FROM my_orders")).toBe(0);
    expect(await problemsIn(copy)).toEqual([]);
  });

  it("a view the connector cannot read is not a way in", async () => {
    const copy = await scratchCopy();
    await copy.admin((client) => client.query("CREATE VIEW public.owner_only AS SELECT * FROM orders"));
    expect(await problemsIn(copy)).toEqual([]);
  });

  it("a materialized view is a stored copy with no policy at all; the check finds it", async () => {
    const copy = await scratchCopy();
    await copy.admin(async (client) => {
      await client.query("CREATE MATERIALIZED VIEW public.order_snapshot AS SELECT * FROM orders");
      await client.query("GRANT SELECT ON public.order_snapshot TO stockroom_app");
    });
    expect(await orderCountSeenBy(copy, "SELECT count(*)::int AS n FROM order_snapshot")).toBe(120); // the leak
    expect((await problemsIn(copy)).join("\n")).toMatch(/public\.order_snapshot: the connector can read a materialized view/);
  });
});

describe("TRUNCATE", () => {
  it("really does ignore the policies: with the right, a company with no rows empties everyone's table", async () => {
    const copy = await scratchCopy();
    await copy.admin((client) => client.query("GRANT TRUNCATE ON order_items TO stockroom_app"));
    const emptied = await copy.using(() =>
      asConnector(async (client) => {
        await client.query("BEGIN");
        try {
          await client.query(SET_TENANT_SQL, [OTHER_COMPANY]);
          await client.query("TRUNCATE order_items");
        } finally {
          await client.query("ROLLBACK");
        }
        return true;
      }),
    );
    expect(emptied).toBe(true); // a company that owns nothing was allowed to wipe the demo company's lines
  });

  it.each([
    ["the connector", "GRANT TRUNCATE ON orders TO stockroom_app", /public\.orders: the connector may TRUNCATE it/],
    ["the owner", "GRANT TRUNCATE ON customers TO stockroom_owner", /public\.customers: the owner may TRUNCATE it/],
    ["PUBLIC", "GRANT TRUNCATE ON products TO PUBLIC", /public\.products: PUBLIC may TRUNCATE it/],
  ])("is caught when %s is given it", async (_who, grant, expected) => {
    const copy = await scratchCopy();
    await copy.admin((client) => client.query(grant));
    expect((await problemsIn(copy)).join("\n")).toMatch(expected);
  });
});

describe("policies that are wrong, found by reading them", () => {
  const cases: Array<[string, string[], RegExp]> = [
    ["WITH CHECK (true)", ["ALTER POLICY tenant_isolation ON orders WITH CHECK (true)"], /public\.orders, policy tenant_isolation: WITH CHECK does not compare org_id with app\.tenant_id \(it is true\)/],
    ["USING (true)", ["ALTER POLICY tenant_isolation ON orders USING (true)"], /public\.orders, policy tenant_isolation: USING does not compare org_id/],
    [
      "no WITH CHECK at all",
      ["DROP POLICY tenant_isolation ON orders", "CREATE POLICY tenant_isolation ON orders USING (org_id = current_setting('app.tenant_id', true))"],
      /public\.orders, policy tenant_isolation: no WITH CHECK/,
    ],
    [
      "a policy for SELECT only",
      ["DROP POLICY tenant_isolation ON orders", "CREATE POLICY tenant_isolation ON orders FOR SELECT USING (org_id = current_setting('app.tenant_id', true))"],
      /public\.orders, policy tenant_isolation: it covers only some commands/,
    ],
    ["a policy for the connector only", ["ALTER POLICY tenant_isolation ON orders TO stockroom_app"], /public\.orders, policy tenant_isolation: it names roles, so the table's owner is not covered/],
    ["row-level security switched off", ["ALTER TABLE orders DISABLE ROW LEVEL SECURITY"], /public\.orders: row-level security is not enabled/],
    ["row-level security not forced", ["ALTER TABLE orders NO FORCE ROW LEVEL SECURITY"], /public\.orders: row-level security is not FORCED/],
    ["a policy compared with the wrong column", ["ALTER POLICY tenant_isolation ON orders USING (order_id > 0) WITH CHECK (order_id > 0)"], /public\.orders, policy tenant_isolation: USING does not compare org_id/],
    ["a table with no org_id readable by the connector", ["GRANT SELECT ON staging.sales_1nf TO stockroom_app"], /staging\.sales_1nf: the connector can use it, but it has no org_id column/],
    [
      "a new table with a company column but no policy",
      ["CREATE TABLE public.notes (org_id text NOT NULL, body text)", "GRANT SELECT, INSERT ON public.notes TO stockroom_app"],
      /public\.notes: row-level security is not enabled/,
    ],
    [
      "a new table with RLS on but no policy",
      ["CREATE TABLE public.notes (org_id text NOT NULL, body text)", "ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY", "ALTER TABLE public.notes FORCE ROW LEVEL SECURITY", "GRANT SELECT ON public.notes TO stockroom_app"],
      /public\.notes: row-level security is on but there is no policy/,
    ],
  ];

  it.each(cases)("catches %s", async (_label, statements, expected) => {
    const copy = await scratchCopy();
    await copy.admin(async (client) => {
      for (const sql of statements) await client.query(sql);
    });
    expect((await problemsIn(copy)).join("\n")).toMatch(expected);
  });
});
