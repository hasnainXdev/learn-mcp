import { Buffer } from "node:buffer";
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { containsPattern, decodeCursor, encodeCursor } from "../src/sales/orders";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { callTool, defaultCaller, LANES, rpc, type Send, type ToolReply } from "./helpers";

// list_orders and get_sales_summary, called through /mcp the way Claude and
// ChatGPT call them. Every expected figure is computed here with a SEPARATE query
// as the table owner, never by the tool's own SQL, so a wrong query cannot
// agree with itself.

// One token per person for the whole file: paging makes many calls.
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

interface Order {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: Order[];
  count: number;
  has_more: boolean;
  next_cursor: string | null;
  filters: Record<string, unknown>;
}
interface Summary {
  group_by: string;
  columns: string[];
  rows: Record<string, string | number | null>[];
  row_count: number;
  truncated: boolean;
  total: { orders: number; revenue: number };
}

const structured = <T>(reply: ToolReply) => {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";

let alice: TestUser; // company A: the demo data as the seed script copies it
let bob: TestUser; // company B: the same data with every quantity doubled
let carol: TestUser; // company C: no sales data at all

beforeAll(async () => {
  alice = { userId: (await defaultCaller()).userId, orgId: (await defaultCaller()).orgId };
  bob = await createUser();
  carol = await createUser();
  await asOwner(async (client) => {
    await seedCompany(client, alice.orgId);
    await seedCompany(client, bob.orgId);
    await client.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [bob.orgId]);
  });
});

// All of a company's orders, newest first, worked out independently of the tool.
async function expectedOrders(orgId: string, where = "TRUE", params: unknown[] = []): Promise<Order[]> {
  return asOwner(async (client) => {
    const { rows } = await client.query(
      `SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.customer_id,
              c.name AS customer, c.city,
              (SELECT count(*) FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id)::int AS lines,
              (SELECT sum(i.quantity) FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id)::int AS units,
              (SELECT round(sum(i.quantity * i.unit_price), 2) FROM order_items i WHERE i.org_id = o.org_id AND i.order_id = o.order_id)::float8 AS total
         FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        WHERE o.org_id = $1 AND (${where})
        ORDER BY o.order_date DESC, o.order_id DESC`,
      [orgId, ...params],
    );
    return rows as Order[];
  });
}

const listOrders = (args: Record<string, unknown>, who: TestUser = alice) =>
  callTool("modern", "list_orders", args, sendAs(who));

// Follows next_cursor until the last page, as a model would.
async function allPages(args: Record<string, unknown>, who: TestUser = alice): Promise<Page[]> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const page = structured<Page>(await listOrders({ ...args, ...(cursor ? { cursor } : {}) }, who));
    pages.push(page);
    if (!page.next_cursor) return pages;
    cursor = page.next_cursor;
  }
  throw new Error("paging did not end");
}

describe("the tools list", () => {
  it.each(LANES)("has both new tools, read-only, with no company, user or SQL input (%s clients)", async (lane) => {
    const reply = await rpc(lane, "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown> }; annotations: Record<string, boolean> }[];
    }).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(Object.keys(byName.list_orders.inputSchema.properties).sort()).toEqual(["cursor", "customer", "from_date", "limit", "product", "to_date"]);
    expect(Object.keys(byName.get_sales_summary.inputSchema.properties).sort()).toEqual(["from_date", "group_by", "limit", "to_date"]);
    for (const name of ["list_orders", "get_sales_summary"]) {
      expect(byName[name].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(Object.keys(byName[name].inputSchema.properties).join(" ")).not.toMatch(/sql|query|org|company|user|tenant/i);
      expect(byName[name].description).toMatch(/Use (it )?(when|for)/);
    }
    // The description tells the model how to continue, and not to invent a cursor.
    expect(byName.list_orders.description).toContain("next_cursor");
    expect(byName.list_orders.description).toMatch(/never invent a cursor/);
  });
});

describe("list_orders: pages", () => {
  it("returns the newest 20 orders by default, with a way to continue", async () => {
    const expected = await expectedOrders(alice.orgId);
    const page = structured<Page>(await listOrders({}));
    expect(page.count).toBe(20);
    expect(page.orders).toEqual(expected.slice(0, 20));
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).toEqual(expect.any(String));
    expect(page.filters).toEqual({ limit: 20 });
  });

  it.each([7, 20, 50])("walks every order exactly once, newest first, with a page size of %i", async (limit) => {
    const expected = await expectedOrders(alice.orgId);
    expect(expected).toHaveLength(120);

    const pages = await allPages({ limit });
    const seen = pages.flatMap((page) => page.orders);

    // No gap, no repeat, same order as an independent query.
    expect(seen.map((o) => o.order_id)).toEqual(expected.map((o) => o.order_id));
    expect(new Set(seen.map((o) => o.order_id)).size).toBe(120);
    expect(pages).toHaveLength(Math.ceil(120 / limit));
    // Every page but the last is full and says there is more; the last says it is the end.
    for (const page of pages.slice(0, -1)) {
      expect(page.count).toBe(limit);
      expect(page.has_more).toBe(true);
    }
    expect(pages.at(-1)?.has_more).toBe(false);
    expect(pages.at(-1)?.next_cursor).toBeNull();
  });

  it("works the same for legacy clients", async () => {
    const reply = await callTool("legacy", "list_orders", { limit: 5 });
    expect(structured<Page>(reply).count).toBe(5);
  });

  it("puts the cursor in the text too, for a client that only reads text", async () => {
    const reply = await listOrders({ limit: 5 });
    const page = structured<Page>(reply);
    expect(text(reply)).toContain(`cursor "${page.next_cursor}"`);
    expect(text(reply)).toContain("order | date | customer");
    // The last page says so.
    const pages = await allPages({ limit: 50 });
    const cursorForLastPage = pages[pages.length - 2].next_cursor as string;
    expect(text(await listOrders({ limit: 50, cursor: cursorForLastPage }))).toContain("That is the last page.");
  });

  it("does not skip or repeat an order when a new one arrives between two pages", async () => {
    const expected = await expectedOrders(alice.orgId);
    const first = structured<Page>(await listOrders({ limit: 10 }));

    // A new, newest order lands after the model read page 1. With OFFSET paging
    // every order would shift down one place and page 2 would start with a repeat.
    await asOwner(async (client) => {
      await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT $1, 9001, min(customer_id), DATE '2027-01-01' FROM customers WHERE org_id = $1", [alice.orgId]);
      await client.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, 9001, 1, min(product_id), 1, 1.00 FROM products WHERE org_id = $1", [alice.orgId]);
    });
    try {
      const second = structured<Page>(await listOrders({ limit: 10, cursor: first.next_cursor as string }));
      expect(second.orders.map((o) => o.order_id)).toEqual(expected.slice(10, 20).map((o) => o.order_id));
      // A fresh read from the top does show the new order first.
      expect(structured<Page>(await listOrders({ limit: 1 })).orders[0].order_id).toBe(9001);
    } finally {
      await asOwner(async (client) => {
        await client.query("DELETE FROM order_items WHERE org_id = $1 AND order_id = 9001", [alice.orgId]);
        await client.query("DELETE FROM orders WHERE org_id = $1 AND order_id = 9001", [alice.orgId]);
      });
    }
  });

  it("keeps a page small enough for the model's context", async () => {
    const reply = await listOrders({ limit: 50 });
    const page = structured<Page>(reply);
    expect(page.count).toBe(50);
    // The biggest allowed page, in both the structured data and the text.
    expect(JSON.stringify(page).length).toBeLessThan(12_000);
    expect(text(reply).length).toBeLessThan(8_000);
  });
});

describe("list_orders: totals", () => {
  it("reports each order's lines, units and total as the lines add up", async () => {
    const expected = await expectedOrders(alice.orgId);
    const all = (await allPages({ limit: 50 })).flatMap((p) => p.orders);
    expect(all).toEqual(expected);
    // The first order of the sample year, spelled out: no hidden rounding.
    const sum = all.reduce((acc, o) => acc + o.total, 0);
    expect(Math.round(sum * 100) / 100).toBe(7275.3);
    expect(all.reduce((acc, o) => acc + o.lines, 0)).toBe(244);
  });
});

describe("list_orders: filters", () => {
  it("limits to a date range, both ends included", async () => {
    const expected = await expectedOrders(alice.orgId, "o.order_date BETWEEN $2 AND $3", ["2026-03-01", "2026-03-31"]);
    expect(expected.length).toBeGreaterThan(0);
    const got = (await allPages({ from_date: "2026-03-01", to_date: "2026-03-31", limit: 5 })).flatMap((p) => p.orders);
    expect(got).toEqual(expected);
    // An end date alone, and a start date alone.
    const upTo = await expectedOrders(alice.orgId, "o.order_date <= $2", ["2026-01-31"]);
    expect((await allPages({ to_date: "2026-01-31", limit: 50 })).flatMap((p) => p.orders)).toEqual(upTo);
    const from = await expectedOrders(alice.orgId, "o.order_date >= $2", ["2026-11-01"]);
    expect((await allPages({ from_date: "2026-11-01", limit: 50 })).flatMap((p) => p.orders)).toEqual(from);
  });

  it("finds a customer by part of the name, in any letter case", async () => {
    for (const spelling of ["asha", "ASHA", "  Asha Tra  "]) {
      const expected = await expectedOrders(alice.orgId, "c.name ILIKE $2", [`%${spelling.trim()}%`]);
      expect(expected.length, spelling).toBeGreaterThan(0);
      const got = (await allPages({ customer: spelling, limit: 50 })).flatMap((p) => p.orders);
      expect(got, spelling).toEqual(expected);
    }
  });

  it("finds a customer by part of the email", async () => {
    const email = await asOwner(async (client) => (await client.query("SELECT email FROM customers WHERE org_id = $1 AND name = 'Asha Traders'", [alice.orgId])).rows[0].email as string);
    const fragment = email.split("@")[0];
    const expected = await expectedOrders(alice.orgId, "c.email ILIKE $2", [`%${fragment}%`]);
    expect(expected.length).toBeGreaterThan(0);
    const got = (await allPages({ customer: fragment, limit: 50 })).flatMap((p) => p.orders);
    expect(got).toEqual(expected);
  });

  it("finds orders that include a product, and still shows each whole order", async () => {
    const expected = await expectedOrders(
      alice.orgId,
      "EXISTS (SELECT 1 FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = o.org_id AND i.order_id = o.order_id AND p.name ILIKE $2)",
      ["%sugar%"],
    );
    expect(expected.length).toBeGreaterThan(0);
    const got = (await allPages({ product: "sugar", limit: 50 })).flatMap((p) => p.orders);
    expect(got).toEqual(expected);
    // At least one matching order has other lines too, and keeps its full total.
    expect(got.some((o) => o.lines > 1)).toBe(true);
  });

  it("combines every filter with AND", async () => {
    const expected = await expectedOrders(
      alice.orgId,
      `o.order_date >= $2 AND c.name ILIKE $3 AND EXISTS (SELECT 1 FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE i.org_id = o.org_id AND i.order_id = o.order_id AND p.name ILIKE $4)`,
      ["2026-01-01", "%mart%", "%sugar%"],
    );
    expect(expected.length).toBeGreaterThan(0);
    const got = (await allPages({ from_date: "2026-01-01", customer: "mart", product: "sugar", limit: 50 })).flatMap((p) => p.orders);
    expect(got).toEqual(expected);
    // Each filter alone matches more than all three together.
    expect((await expectedOrders(alice.orgId, "c.name ILIKE $2", ["%mart%"])).length).toBeGreaterThan(expected.length);
  });

  it("treats % and _ in the text as ordinary characters, not wildcards", async () => {
    // If they were wildcards, these would match every customer.
    for (const customer of ["%%", "__", "a%"]) {
      const page = structured<Page>(await listOrders({ customer }));
      expect(page.count, customer).toBe(0);
    }
    expect(containsPattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });

  it("echoes only the filters that were set", async () => {
    const page = structured<Page>(await listOrders({ customer: "asha", from_date: "2026-02-01", limit: 3 }));
    expect(page.filters).toEqual({ from_date: "2026-02-01", customer: "asha", limit: 3 });
  });
});

describe("list_orders: refusals the model can fix", () => {
  it("rejects a cursor this server did not make", async () => {
    const bad = [
      "not-a-cursor",
      "",
      encodeCursor({ d: "2026-02-31", id: 5, o: alice.orgId, u: alice.userId }),
      Buffer.from(JSON.stringify({ d: "2026-03-01", id: -4, o: alice.orgId, u: alice.userId })).toString("base64url"),
      Buffer.from(JSON.stringify({ d: "2026-03-01" })).toString("base64url"),
      // The old shape, made before cursors named their owner, is no longer accepted.
      Buffer.from(JSON.stringify({ d: "2026-03-01", id: 5 })).toString("base64url"),
    ];
    for (const cursor of bad) {
      const reply = await listOrders({ cursor });
      expect(reply.result?.isError, JSON.stringify(cursor)).toBe(true);
      expect(text(reply)).toMatch(/cursor/);
    }
    expect(decodeCursor("not-a-cursor")).toBeUndefined();
  });

  it("ignores anything extra inside a cursor, and none of it reaches SQL", async () => {
    const cursor = Buffer.from(JSON.stringify({ d: "2026-03-01", id: 1, o: alice.orgId, u: alice.userId, extra: "'; DROP TABLE orders; --" })).toString("base64url");
    expect(structured<Page>(await listOrders({ cursor })).count).toBeGreaterThan(0);
    const still = await asOwner(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.orgId])).rows[0].n);
    expect(still).toBe(120);
  });

  it("explains bad filters as tool errors", async () => {
    const backwards = await listOrders({ from_date: "2026-06-01", to_date: "2026-01-01" });
    expect(backwards.result?.isError).toBe(true);
    expect(text(backwards)).toMatch(/after to_date/);
    for (const bad of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { customer: "a" }, { product: "x".repeat(61) }, { from_date: "2026-02-31" }, { from_date: "last week" }]) {
      const reply = await listOrders(bad);
      expect(reply.result?.isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("never lets text become SQL", async () => {
    const attack = await listOrders({ customer: "x'; DROP TABLE orders; --", product: "') OR 1=1 --" });
    expect(structured<Page>(attack).count).toBe(0);
    const still = await asOwner(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [alice.orgId])).rows[0].n);
    expect(still).toBe(120);
  });

  it("says plainly when nothing matched, and when there is no data at all", async () => {
    expect(text(await listOrders({ from_date: "2030-01-01" }))).toMatch(/No orders matched/);
    const empty = await listOrders({}, carol);
    expect(structured<Page>(empty).count).toBe(0);
    expect(text(empty)).toMatch(/no sales data loaded/);
  });
});

describe("list_orders: each company sees only its own orders", () => {
  it("lists company B's orders, with B's own customers and B's doubled quantities", async () => {
    const mine = await expectedOrders(bob.orgId);
    const got = (await allPages({ limit: 50 }, bob)).flatMap((p) => p.orders);
    expect(got).toEqual(mine);

    // The same order number exists in both companies; B's total is double A's.
    const aliceFirst = structured<Page>(await listOrders({ limit: 1 })).orders[0];
    const bobFirst = got.find((o) => o.order_id === aliceFirst.order_id) as Order;
    expect(bobFirst.total).toBeCloseTo(aliceFirst.total * 2, 2);
    // Every customer shown to B really is one of B's.
    const bobsCustomers = await asOwner(async (client) => (await client.query("SELECT customer_id FROM customers WHERE org_id = $1", [bob.orgId])).rows.map((r) => r.customer_id as number));
    for (const order of got) expect(bobsCustomers).toContain(order.customer_id);
  });

  it("refuses a cursor made for another company, and says to start again", async () => {
    const aliceCursor = structured<Page>(await listOrders({ limit: 10 })).next_cursor as string;
    const viaCursor = await listOrders({ limit: 10, cursor: aliceCursor }, bob);
    expect(viaCursor.result?.isError).toBe(true);
    expect(text(viaCursor)).toMatch(/different person or company.*page one/);
    // The refusal says nothing about what A's cursor pointed at.
    expect(text(viaCursor)).not.toContain(alice.orgId);
  });

  it("refuses a cursor made for another person, even in the same company", async () => {
    const aliceCursor = structured<Page>(await listOrders({ limit: 10 })).next_cursor as string;
    // A cursor that names Alice's company but a different person: a colleague's, or a forgery.
    const decoded = decodeCursor(aliceCursor);
    expect(decoded).toBeDefined();
    const forged = encodeCursor({ ...(decoded as NonNullable<typeof decoded>), u: "someone-else" });
    const reply = await listOrders({ limit: 10, cursor: forged });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/different person or company/);
  });

  it("refuses a cursor that names another company, used by that company's own caller", async () => {
    // B's caller sending a cursor with A's company inside is refused the same way.
    const forged = encodeCursor({ d: "2026-03-01", id: 5, o: alice.orgId, u: bob.userId });
    const reply = await listOrders({ limit: 10, cursor: forged }, bob);
    expect(reply.result?.isError).toBe(true);
  });

  it("does not find a customer or order that only exists in the other company", async () => {
    // B gets a customer with a real order, so a leak would have something to show.
    await asOwner(async (client) => {
      await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Secret Bazaar', 'secret@bazaar.example', 'Quetta')", [bob.orgId]);
      await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) SELECT $1, 9002, customer_id, DATE '2026-06-15' FROM customers WHERE org_id = $1 AND name = 'Secret Bazaar'", [bob.orgId]);
      await client.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) SELECT $1, 9002, 1, min(product_id), 1, 1.00 FROM products WHERE org_id = $1", [bob.orgId]);
    });
    try {
      expect(structured<Page>(await listOrders({ customer: "secret bazaar" }, bob)).count).toBe(1);
      expect(structured<Page>(await listOrders({ customer: "secret bazaar" })).count).toBe(0);
      expect(structured<Page>(await listOrders({ customer: "bazaar@" })).count).toBe(0);
      expect((await allPages({ limit: 50 })).flatMap((p) => p.orders).some((o) => o.order_id === 9002)).toBe(false);
    } finally {
      await asOwner(async (client) => {
        await client.query("DELETE FROM order_items WHERE org_id = $1 AND order_id = 9002", [bob.orgId]);
        await client.query("DELETE FROM orders WHERE org_id = $1 AND order_id = 9002", [bob.orgId]);
        await client.query("DELETE FROM customers WHERE org_id = $1 AND name = 'Secret Bazaar'", [bob.orgId]);
      });
    }
  });
});

describe("get_sales_summary", () => {
  const summary = (args: Record<string, unknown>, who: TestUser = alice) =>
    callTool("modern", "get_sales_summary", args, sendAs(who));

  const money = async (orgId: string, from = "0001-01-01", to = "9999-12-31") =>
    asOwner(async (client) => {
      const { rows } = await client.query(
        `SELECT count(DISTINCT o.order_id)::int AS orders, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
           FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3`,
        [orgId, from, to],
      );
      return rows[0] as { orders: number; revenue: number };
    });

  it("totals by month: twelve months that add up to the year", async () => {
    const result = structured<Summary>(await summary({ group_by: "month" }));
    expect(result.columns).toEqual(["month", "orders", "revenue"]);
    expect(result.rows).toHaveLength(12);
    expect(result.rows[0].month).toBe("2025-12");
    expect(result.rows.at(-1)?.month).toBe("2026-11");
    expect(result.truncated).toBe(false);
    expect(result.total).toEqual({ orders: 120, revenue: 7275.3 });
    expect(result.rows.reduce((acc, r) => acc + (r.revenue as number), 0)).toBeCloseTo(7275.3, 2);
    expect(result.rows.reduce((acc, r) => acc + (r.orders as number), 0)).toBe(120);
  });

  it("gives the same figures as answer_business_question", async () => {
    const pairs = [
      ["month", "monthly_revenue", 12],
      ["product", "top_products", 16],
      ["customer", "best_customers", 12],
    ] as const;
    for (const [groupBy, question, limit] of pairs) {
      const mine = structured<Summary>(await summary({ group_by: groupBy, limit }));
      const theirs = structured<{ rows: Summary["rows"] }>(await callTool("modern", "answer_business_question", { question, limit }, sendAs(alice)));
      expect(mine.rows, groupBy).toEqual(theirs.rows);
    }
  });

  it("totals by product, best seller first, and says when it cut the list", async () => {
    const result = structured<Summary>(await summary({ group_by: "product" }));
    expect(result.columns).toEqual(["product", "category", "units", "revenue"]);
    expect(result.rows).toHaveLength(12);
    expect(result.truncated).toBe(true); // 16 products, 12 shown
    const revenues = result.rows.map((r) => r.revenue as number);
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
    // The grand total still covers every product, not only the 12 shown.
    expect(result.total.revenue).toBe(7275.3);
    expect(revenues.reduce((a, b) => a + b, 0)).toBeLessThan(7275.3);
    // With room for all 16 the rows add up to the total and nothing is cut.
    const all = structured<Summary>(await summary({ group_by: "product", limit: 50 }));
    expect(all.rows).toHaveLength(16);
    expect(all.truncated).toBe(false);
    expect(all.rows.reduce((acc, r) => acc + (r.revenue as number), 0)).toBeCloseTo(7275.3, 2);
  });

  it("totals by customer, best first", async () => {
    const result = structured<Summary>(await summary({ group_by: "customer", limit: 3 }));
    expect(result.columns).toEqual(["customer", "city", "orders", "revenue"]);
    expect(result.rows).toHaveLength(3);
    expect(result.truncated).toBe(true); // 12 customers
    const revenues = result.rows.map((r) => r.revenue as number);
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
  });

  it("keeps the most recent months when asked for fewer", async () => {
    const result = structured<Summary>(await summary({ group_by: "month", limit: 3 }));
    expect(result.rows.map((r) => r.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(result.truncated).toBe(true);
    expect(result.total).toEqual({ orders: 120, revenue: 7275.3 });
  });

  it("limits to a period, and the total covers exactly that period", async () => {
    const expected = await money(alice.orgId, "2026-03-01", "2026-05-31");
    for (const groupBy of ["month", "product", "customer"]) {
      const result = structured<Summary>(await summary({ group_by: groupBy, from_date: "2026-03-01", to_date: "2026-05-31", limit: 50 }));
      expect(result.total, groupBy).toEqual(expected);
      expect(result.rows.reduce((acc, r) => acc + (r.revenue as number), 0)).toBeCloseTo(expected.revenue, 2);
    }
    const months = structured<Summary>(await summary({ group_by: "month", from_date: "2026-03-01", to_date: "2026-05-31" }));
    expect(months.rows.map((r) => r.month)).toEqual(["2026-03", "2026-04", "2026-05"]);
  });

  it("reports an empty period as zero, not as an error", async () => {
    const reply = await summary({ group_by: "month", from_date: "2030-01-01" });
    const result = structured<Summary>(reply);
    expect(result.rows).toEqual([]);
    expect(result.total).toEqual({ orders: 0, revenue: 0 });
    expect(text(reply)).toMatch(/No sales matched/);
  });

  it("says plainly when the company has no data", async () => {
    const reply = await summary({ group_by: "customer" }, carol);
    expect(structured<Summary>(reply).rows).toEqual([]);
    expect(text(reply)).toMatch(/no sales data loaded/);
  });

  it("puts the figures in the text too", async () => {
    const reply = await summary({ group_by: "month", limit: 3 });
    expect(text(reply)).toContain("Total for the whole period: 120 orders, 7275.30 revenue.");
    expect(text(reply)).toContain("month | orders | revenue");
    expect(text(reply)).toContain("Only the most recent 3 months are shown");
  });

  it("explains bad input as tool errors", async () => {
    expect((await summary({ group_by: "month", from_date: "2026-06-01", to_date: "2026-01-01" })).result?.isError).toBe(true);
    for (const bad of [{}, { group_by: "weather" }, { group_by: "month", limit: 0 }, { group_by: "month", limit: 51 }, { group_by: "month", from_date: "2026-02-31" }]) {
      expect((await summary(bad)).result?.isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("totals each company's own sales only", async () => {
    const mine = structured<Summary>(await summary({ group_by: "month" }, bob));
    expect(mine.total).toEqual(await money(bob.orgId));
    // B's quantities are doubled, so B's revenue is twice A's.
    expect(mine.total.revenue).toBeCloseTo(7275.3 * 2, 2);
    expect(mine.total.orders).toBe(120);
  });
});
