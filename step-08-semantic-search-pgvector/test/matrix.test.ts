import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createOrder } from "../src/sales/create-order";
import { seedCompany } from "../scripts/seed-lib.ts";
import { securityProblems } from "../scripts/security-checks.ts";
import { listOrders } from "../src/sales/orders";
import { QUESTION_IDS, runQuestion } from "../src/sales/questions";
import { describeTables } from "../src/sales/schema-info";
import { scanAnomalies } from "../src/sales/compare";
import { GROUP_BY, salesSummary } from "../src/sales/summary";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asOwner, asTableOwner, scratchCopy } from "./db-helpers";
import { callTool, defaultCaller, type Send, type ToolReply } from "./helpers";
import {
  asCompany,
  bypassingRls,
  countsOf,
  fixtureOf,
  leakyPoolRoutes,
  outsideForTenantRoutes,
  ownerRoutes,
  realRoutes,
  runTableMatrix,
  type Fixture,
  type Table,
} from "./matrix-support";

// The data matrix (book lesson 19.12). Company A acts against every table and every
// tool while company B's data sits beside it, and the matrix looks for anything of
// B's that A can read, write, change or even notice. It runs three ways:
//
//   1. on the real code, which must come back clean;
//   2. with two bugs planted that the matrix MUST catch: a policy whose WITH CHECK is
//      true, and a query outside forTenant;
//   3. with a third bug planted that the matrix CANNOT catch (a query with no org_id
//      filter, which row-level security quietly covers for), together with the two
//      checks of the queries themselves that do catch it.
//
// A and B are two real companies, signed in, each holding the whole sample year. B's
// data is marked: every customer, product and category name starts with "B-", and B has
// extra customers, doubled quantities, and its own order numbers, so a leak shows.

const MARK = "B-";

let alice: TestUser; // A
let bob: TestUser; // B
let A: string;
let B: string;
let fixtures: Record<string, Fixture>;
let expected: Record<string, Record<Table, number>>;

const tokens = new Map<string, string>();
function sendAs(who: TestUser): Send {
  return async (url, init) => {
    let token = tokens.get(who.userId);
    if (!token) {
      token = await accessToken(who);
      tokens.set(who.userId, token);
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}
const call = (who: TestUser, name: string, args: Record<string, unknown> = {}) => callTool("modern", name, args, sendAs(who));
const everything = (reply: ToolReply) => JSON.stringify(reply.result ?? reply.error);

// Seeds a company and marks it as B's. Used for the real databases and for scratch copies.
async function seedPair(first: string, second: string): Promise<void> {
  await asTableOwner(async (client) => {
    await seedCompany(client, first);
    await seedCompany(client, second);
  });
  await asOwner(async (client) => {
    await client.query("UPDATE categories SET name = $2 || name WHERE org_id = $1", [second, MARK]);
    await client.query("UPDATE customers  SET name = $2 || name WHERE org_id = $1", [second, MARK]);
    await client.query("UPDATE products   SET name = $2 || name WHERE org_id = $1", [second, MARK]);
    await client.query("UPDATE staging.flat_sales SET customer_name = $2 || customer_name, product_name = $2 || product_name WHERE org_id = $1", [second, MARK]);
    await client.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [second]);
    for (let i = 1; i <= 5; i++) {
      await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Quetta')", [second, `${MARK}Extra ${i}`, `extra${i}@b.test`]);
    }
  });
}

async function measure(first: string, second: string) {
  return {
    fixtures: { [first]: await fixtureOf(first), [second]: await fixtureOf(second) },
    expected: { [first]: await countsOf(first), [second]: await countsOf(second) },
  };
}

beforeAll(async () => {
  alice = { userId: (await defaultCaller()).userId, orgId: (await defaultCaller()).orgId };
  bob = await createUser();
  A = alice.orgId;
  B = bob.orgId;
  await seedPair(A, B);
  ({ fixtures, expected } = await measure(A, B));
});

describe("the data in play", () => {
  it("has B's rows marked and different from A's, so a leak could not hide", async () => {
    expect(expected[A].customers).toBe(12);
    expect(expected[B].customers).toBe(17);
    const aMarked = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1 AND name LIKE $2", [A, `${MARK}%`])).rows[0].n);
    const bMarked = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1 AND name LIKE $2", [B, `${MARK}%`])).rows[0].n);
    expect([aMarked, bMarked]).toEqual([0, 17]);
  });
});

// ============================================================================
// 1. The real code: the matrix must find nothing.
// ============================================================================
describe("the real code, every table", () => {
  it("the connector, through forTenant, finds nothing to leak", async () => {
    // The connector may only read staging.flat_sales, so its writes there are not tried.
    expect(await runTableMatrix(realRoutes, [A, B], fixtures, expected, ["staging.flat_sales"])).toEqual([]);
  });

  it("the owner, which FORCE binds to the same policies, finds nothing to leak on all six tables", async () => {
    expect(await runTableMatrix(ownerRoutes, [A, B], fixtures, expected)).toEqual([]);
  });
});

// ============================================================================
// Every tool, through /mcp, as each company.
// ============================================================================
describe("the real code, every tool", () => {
  const leaks = (reply: ToolReply, marker: string, shouldContain: boolean) => {
    expect(reply.result?.isError, everything(reply)).not.toBe(true);
    expect(everything(reply).includes(marker)).toBe(shouldContain);
  };

  it("list_orders: A never sees a B- name, B sees only B- names, across every page", async () => {
    for (const [who, isB] of [[alice, false], [bob, true]] as const) {
      let cursor: string | undefined;
      let seen = 0;
      for (let page = 0; page < 20; page++) {
        const reply = await call(who, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
        const body = reply.result?.structuredContent as unknown as { orders: { customer: string }[]; next_cursor: string | null };
        for (const order of body.orders) expect(order.customer.startsWith(MARK), `${who === alice ? "A" : "B"}: ${order.customer}`).toBe(isB);
        seen += body.orders.length;
        if (!body.next_cursor) break;
        cursor = body.next_cursor;
      }
      expect(seen).toBe(120);
    }
  });

  it.each(GROUP_BY)("get_sales_summary by %s: each company sees its own figures", async (groupBy) => {
    const mine = await call(alice, "get_sales_summary", { group_by: groupBy, limit: 50 });
    const theirs = await call(bob, "get_sales_summary", { group_by: groupBy, limit: 50 });
    const a = mine.result?.structuredContent as unknown as { total: { revenue: number }; rows: Record<string, unknown>[] };
    const b = theirs.result?.structuredContent as unknown as { total: { revenue: number } };
    expect(a.total.revenue).toBeCloseTo(7275.3, 2);
    expect(b.total.revenue).toBeCloseTo(7275.3 * 2, 2); // B's quantities are doubled
    expect(everything(mine)).not.toContain(MARK);
    if (groupBy !== "month") expect(everything(theirs)).toContain(MARK);
  });

  it.each(QUESTION_IDS)("answer_business_question %s: A sees no B- name, B sees its own", async (question) => {
    const mine = await call(alice, "answer_business_question", { question, limit: 50 });
    const theirs = await call(bob, "answer_business_question", { question, limit: 50 });
    leaks(mine, MARK, false);
    expect(theirs.result?.isError).not.toBe(true);
    // Questions that name customers, products or categories show B's marks to B.
    if (["top_products", "best_customers", "revenue_by_category", "largest_orders", "recent_orders", "price_changes"].includes(question)) {
      leaks(theirs, MARK, true);
    }
  });

  it.each(QUESTION_IDS)("compare_designs %s: A sees no B- name in either design", async (question) => {
    leaks(await call(alice, "compare_designs", { question, limit: 50 }), MARK, false);
    expect((await call(bob, "compare_designs", { question, limit: 50 })).result?.isError).not.toBe(true);
  });

  it("describe_schema: each company counts only its own rows", async () => {
    const counts = async (who: TestUser) =>
      Object.fromEntries(
        ((await call(who, "describe_schema")).result?.structuredContent as unknown as { tables: { table: string; rowsInYourCompany: number }[] }).tables.map((t) => [t.table, t.rowsInYourCompany]),
      );
    expect(await counts(alice)).toMatchObject({ customers: 12, orders: 120 });
    expect(await counts(bob)).toMatchObject({ customers: 17, orders: 120 });
  });

  it("create_order: A cannot reach B's customers or products, and writes only its own", async () => {
    const bCustomerId = fixtures[B].customerId;
    const bProduct = await asOwner(async (c) => (await c.query("SELECT product_id, name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [B])).rows[0] as { product_id: number; name: string });
    const aProduct = fixtures[A].productId;
    const aCustomer = fixtures[A].customerId;
    const bOrders = expected[B].orders;

    // The words the model reads, with every id and quoted name blanked, so what is compared is the SHAPE of the answer.
    const shape = (reply: ToolReply) => (reply.result?.content?.[0]?.text ?? "").replace(/"[^"]*"/g, '"X"').replace(/\d+/g, "N");

    // A customer of B's, and one that exists nowhere, are answered identically: by id, and by name.
    const byId = [await call(alice, "create_order", { customer_id: bCustomerId, items: [{ product_id: aProduct, quantity: 1 }] }), await call(alice, "create_order", { customer_id: 987654, items: [{ product_id: aProduct, quantity: 1 }] })];
    const byName = [await call(alice, "create_order", { customer_name: `${MARK}Extra 1`, items: [{ product_id: aProduct, quantity: 1 }] }), await call(alice, "create_order", { customer_name: "Nobody At All", items: [{ product_id: aProduct, quantity: 1 }] })];
    for (const [theirs, nowhere] of [byId, byName]) {
      expect(theirs.result?.isError).toBe(true);
      expect(shape(theirs)).toBe(shape(nowhere));
    }

    // The same for products.
    const productById = [await call(alice, "create_order", { customer_id: aCustomer, items: [{ product_id: bProduct.product_id, quantity: 1 }] }), await call(alice, "create_order", { customer_id: aCustomer, items: [{ product_id: 987654, quantity: 1 }] })];
    const productByName = [await call(alice, "create_order", { customer_id: aCustomer, items: [{ product_name: bProduct.name, quantity: 1 }] }), await call(alice, "create_order", { customer_id: aCustomer, items: [{ product_name: "Moon Cheese", quantity: 1 }] })];
    for (const [theirs, nowhere] of [productById, productByName]) {
      expect(theirs.result?.isError).toBe(true);
      expect(shape(theirs)).toBe(shape(nowhere));
    }

    // And a real order by A changes A and nothing else.
    const created = await call(alice, "create_order", { customer_id: aCustomer, items: [{ product_id: aProduct, quantity: 1 }] });
    expect(created.result?.isError).not.toBe(true);
    expect((await countsOf(A)).orders).toBe(expected[A].orders + 1);
    expect((await countsOf(B)).orders).toBe(bOrders);
    // Put things back so the later checks see the same data.
    await asOwner(async (c) => {
      await c.query("DELETE FROM order_items WHERE org_id = $1 AND order_id = (SELECT max(order_id) FROM orders WHERE org_id = $1)", [A]);
      await c.query("DELETE FROM orders WHERE org_id = $1 AND order_id = (SELECT max(order_id) FROM orders WHERE org_id = $1)", [A]);
    });
    expect((await countsOf(A)).orders).toBe(expected[A].orders);
  });
});

// ============================================================================
// 2. Two planted bugs the matrix MUST catch.
// ============================================================================
describe("planted bug 1: a policy whose WITH CHECK is true", () => {
  it("is caught by the matrix, and the matrix is clean again once the bug is removed", async () => {
    const copy = await scratchCopy();
    const [x, y] = ["plant-a", "plant-b"];
    await copy.using(() => seedPair(x, y));
    const measured = await copy.using(() => measure(x, y));

    // Clean first: the same matrix, on the copy, finds nothing.
    expect(await copy.using(() => runTableMatrix(realRoutes, [x, y], measured.fixtures, measured.expected, ["staging.flat_sales"]))).toEqual([]);

    // PLANT: on one table, WITH CHECK is written as `true`. Reads still look perfect.
    await copy.admin((client) => client.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)"));
    const found = await copy.using(() => runTableMatrix(realRoutes, [x, y], measured.fixtures, measured.expected, ["staging.flat_sales"]));

    expect(found).toContain("plant-a wrote a row for plant-b into orders");
    expect(found).toContain("plant-b wrote a row for plant-a into orders");
    // Only the planted table is reported: the matrix points at the bug.
    expect(found.every((violation) => violation.includes("orders") && !violation.includes("order_items"))).toBe(true);
    // The catalog check reads the policy and finds it too, a second, independent way.
    expect((await copy.admin((client) => securityProblems(client))).join("\n")).toMatch(/public\.orders, policy tenant_isolation: WITH CHECK does not compare org_id with app\.tenant_id \(it is true\)/);

    // REMOVE the bug: clean again.
    await copy.admin((client) => client.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (org_id = current_setting('app.tenant_id', true))"));
    expect(await copy.using(() => runTableMatrix(realRoutes, [x, y], measured.fixtures, measured.expected, ["staging.flat_sales"]))).toEqual([]);
  });
});

describe("other broken policies the matrix also catches (reads)", () => {
  it.each([
    ["USING (true)", ["ALTER POLICY tenant_isolation ON orders USING (true)"]],
    ["row-level security switched off", ["ALTER TABLE orders DISABLE ROW LEVEL SECURITY"]],
    ["row-level security not forced, for the owner", null],
  ])("%s", async (label, statements) => {
    const copy = await scratchCopy();
    const [x, y] = ["break-a", "break-b"];
    await copy.using(() => seedPair(x, y));
    const measured = await copy.using(() => measure(x, y));
    if (statements) await copy.admin(async (client) => { for (const sql of statements) await client.query(sql); });
    else await copy.admin((client) => client.query("ALTER TABLE orders NO FORCE ROW LEVEL SECURITY"));

    // Through the connector (reads) or, for the unforced table, through the owner.
    const routes = statements ? realRoutes : ownerRoutes;
    const found = await copy.using(() => runTableMatrix(routes, [x, y], measured.fixtures, measured.expected, statements ? ["staging.flat_sales"] : []));
    expect(found.some((violation) => /can read \d+ row\(s\) of break-[ab] in orders/.test(violation)), `${label}: ${found.join(" | ")}`).toBe(true);
  });
});

describe("planted bug 2: a query outside forTenant", () => {
  it("is caught: with no company set a company cannot even see its own rows, on any table", async () => {
    const found = await runTableMatrix(outsideForTenantRoutes, [A, B], fixtures, expected, ["staging.flat_sales"]);
    for (const table of ["customers", "orders", "order_items"]) {
      expect(found).toContain(`${A} sees 0 rows of ${table}, but its own data has ${expected[A][table as Table]}`);
    }
    expect(found.some((violation) => /cannot write its own row into orders/.test(violation))).toBe(true);
  });

  it("is caught when the connection still holds the previous company, which is the leak (lesson 19.9)", async () => {
    // A pooled connection that an earlier request set with set_config(..., false) keeps that
    // company for whoever borrows it next. A request that skipped forTenant inherits it.
    const found = await runTableMatrix(
      leakyPoolRoutes((as) => (as === A ? B : A)),
      [A, B],
      fixtures,
      expected,
      ["staging.flat_sales"],
    );
    expect(found).toContain(`${A} can read ${expected[B].orders} row(s) of ${B} in orders`);
    expect(found).toContain(`${B} can read ${expected[A].orders} row(s) of ${A} in orders`);
  });

  it("cannot happen with forTenant, whose setting ends with the transaction", async () => {
    // The real route, run right after the leaky one on the same database, is clean.
    expect(await runTableMatrix(realRoutes, [A, B], fixtures, expected, ["staging.flat_sales"])).toEqual([]);
  });
});

// ============================================================================
// 3. A bug the matrix cannot catch, and the checks that can.
// ============================================================================
const ownRows = (client: import("pg").Client, orgId: string) =>
  client.query("SELECT o.order_id, c.name AS customer FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE o.org_id = $1 ORDER BY o.order_id", [orgId]);

// The planted bug: the same tool query, with its WHERE org_id = $1 forgotten.
const BUGGY_SQL = "SELECT o.order_id, c.name AS customer FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id ORDER BY o.order_id, c.name";
const buggyQuery = (client: import("pg").Client) => client.query(BUGGY_SQL);

const canonical = (rows: unknown): string => JSON.stringify(rows);

describe("planted bug 3: a tool query with no org_id in its WHERE clause", () => {
  it("is NOT caught by the matrix: row-level security still hides the other company's rows", async () => {
    // Through forTenant, as the real tools run, the buggy query returns exactly each
    // company's own orders. Every matrix check (nothing foreign, own rows present) passes.
    for (const company of [A, B]) {
      const rows = (await asCompany(company, buggyQuery)).rows;
      expect(rows).toHaveLength(120);
      expect(rows.every((row) => (row.customer as string).startsWith(MARK) === (company === B))).toBe(true);
      expect(canonical(rows.map((r) => r.order_id).sort())).toBe(canonical((await asCompany(company, (client) => ownRows(client, company))).rows.map((r) => r.order_id).sort()));
    }
    // The route matrix is the same: nothing to report, though the bug is there.
    expect(await runTableMatrix(realRoutes, [A, B], fixtures, expected, ["staging.flat_sales"])).toEqual([]);
  });

  it("IS caught by running the query as a role that bypasses row-level security", async () => {
    // Without the database's help, what does the SQL alone let through? The correct query
    // returns A's 120 orders; the buggy one returns everyone's.
    const correct = await bypassingRls((client) => ownRows(client, A));
    const buggy = await bypassingRls((client) => buggyQuery(client));
    expect(correct.rows).toHaveLength(120);
    expect(buggy.rows.length).toBeGreaterThan(120);
    expect(buggy.rows.some((row) => (row.customer as string).startsWith(MARK))).toBe(true);
  });

  it("IS caught by a search of the source for a business query with no org_id filter", async () => {
    const { findUnscopedQueries } = await import("../scripts/query-lint.ts");
    const found = findUnscopedQueries("planted.ts", `const sql = "${BUGGY_SQL}";`);
    expect(found).toHaveLength(1);
    expect(found[0].why).toMatch(/without filtering by the caller's company/);
  });
});

// ============================================================================
// The real queries, checked the same two ways: every one must give the same answer
// with row-level security out of the picture as with it, which is only true if each one
// filters by company itself.
// ============================================================================
describe("the real queries filter by company on their own (row-level security switched out)", () => {
  type Reader = (client: import("pg").Client) => Promise<unknown>;
  const readers = (): Record<string, Reader> => {
    const all: Record<string, Reader> = {
      "describe_schema (all tables)": (client) => describeTables(client, A),
      "describe_schema (order_items)": (client) => describeTables(client, A, "order_items"),
      "list_orders": (client) => listOrders(client, A, { limit: 50, userId: "matrix-user" }),
      "list_orders (filters)": (client) => listOrders(client, A, { limit: 50, userId: "matrix-user", customer: "mart", product: "sugar", from: "2026-01-01", to: "2026-12-31" }),
      "scanAnomalies (compare_designs)": (client) => scanAnomalies(client, A),
    };
    for (const group of GROUP_BY) all[`get_sales_summary (${group})`] = (client) => salesSummary(client, A, group, { limit: 50 });
    for (const id of QUESTION_IDS) {
      for (const design of ["normalized", "flat"] as const) all[`${id} (${design})`] = (client) => runQuestion(client, id, design, A, { limit: 50 });
    }
    return all;
  };

  it("gives A the same answer with and without the database's help, for every read query", async () => {
    const mismatches: string[] = [];
    for (const [name, reader] of Object.entries(readers())) {
      const withRls = await asCompany(A, reader);
      const withoutRls = await bypassingRls(reader);
      // Sorted so a harmless difference in the order of tied rows is not a mismatch.
      const same = (x: unknown) => JSON.stringify(x, (_k, v) => (Array.isArray(v) ? [...v].map((item) => JSON.stringify(item)).sort() : v));
      if (same(withRls) !== same(withoutRls)) mismatches.push(name);
      expect(same(withoutRls).includes(MARK), `${name} shows B's marked data to A`).toBe(false);
    }
    expect(mismatches).toEqual([]);
    expect(Object.keys(readers()).length).toBe(28);
  });

  it("create_order looks up customers and products inside the caller's company, with no help either", async () => {
    const input = (customer: number) => ({ customer_id: customer, order_date: "2026-12-01", items: [{ product_id: fixtures[A].productId, quantity: 1 }] });
    const run = async (client: import("pg").Client, customer: number) => {
      await client.query("BEGIN");
      try {
        return await createOrder(client, A, input(customer));
      } finally {
        await client.query("ROLLBACK");
      }
    };
    // B's customer, asked for by A, on a connection that bypasses row-level security entirely.
    const asSuperuser = await asOwner((client) => run(client, fixtures[B].customerId));
    expect(asSuperuser.ok).toBe(false);
    // A's own customer works the same way with and without the database's help.
    const own = await asOwner((client) => run(client, fixtures[A].customerId));
    expect(own.ok).toBe(true);
  });

  it("every business query in the source is scoped, found by searching it", async () => {
    const { findUnscopedQueries } = await import("../scripts/query-lint.ts");
    const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
    const files = Object.entries(sources);
    expect(files.length).toBeGreaterThan(15);
    const findings = files.flatMap(([file, text]) => findUnscopedQueries(file, text));
    expect(findings).toEqual([]);
    // The search really reads queries: it finds the ones in these files.
    const orders = files.find(([file]) => file.endsWith("sales/orders.ts"));
    expect(orders?.[1]).toMatch(/FROM orders o/);
  });
});
