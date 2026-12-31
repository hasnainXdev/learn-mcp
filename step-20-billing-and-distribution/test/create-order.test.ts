import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { callTool, LANES, rpc, type Send, type ToolReply } from "./helpers";

// create_order, the one tool that writes, called through /mcp. Expected values
// are read back with separate queries as the table owner, so a wrong insert
// cannot agree with itself.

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

interface Line {
  line_no: number;
  product_id: number;
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}
interface Created {
  created: true;
  order: { order_id: number; order_date: string; customer_id: number; customer: string; city: string; lines: Line[]; units: number; total: number };
}

const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";
const structured = <T>(reply: ToolReply) => {
  expect(reply.error).toBeUndefined();
  expect(text(reply)).not.toMatch(/was not created/);
  expect(reply.result?.isError).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};
const today = () => new Date().toISOString().slice(0, 10);

let dave: TestUser; // company D: the demo data
let erin: TestUser; // company E: the demo data too, so numbers and names repeat across companies
let frank: TestUser; // company F: nothing at all

const create = (args: Record<string, unknown>, who: TestUser = dave) => callTool("modern", "create_order", args, sendAs(who));

beforeAll(async () => {
  dave = await createUser();
  erin = await createUser();
  frank = await createUser();
  await asOwner(async (client) => {
    await seedCompany(client, dave.orgId);
    await seedCompany(client, erin.orgId);
  });
});

// --- facts read straight from the database, as the owner ---
const count = (table: "orders" | "order_items", orgId: string) =>
  asOwner(async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n as number);

const products = (orgId: string) =>
  asOwner(async (c) =>
    (await c.query("SELECT product_id, name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY product_id", [orgId])).rows as {
      product_id: number;
      name: string;
      list_price: number;
    }[],
  );

const customers = (orgId: string) =>
  asOwner(async (c) => (await c.query("SELECT customer_id, name, city FROM customers WHERE org_id = $1 ORDER BY customer_id", [orgId])).rows as { customer_id: number; name: string; city: string }[]);

const storedLines = (orgId: string, orderId: number) =>
  asOwner(async (c) =>
    (
      await c.query(
        "SELECT line_no, product_id, quantity, unit_price::float8 AS unit_price FROM order_items WHERE org_id = $1 AND order_id = $2 ORDER BY line_no",
        [orgId, orderId],
      )
    ).rows as { line_no: number; product_id: number; quantity: number; unit_price: number }[],
  );

describe("the tool", () => {
  it.each(LANES)("is listed as a write tool that adds but never deletes, and is not repeatable (%s clients)", async (lane) => {
    const reply = await rpc(lane, "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean }; annotations: Record<string, boolean> }[];
    }).tools;
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool).toBeDefined();
    expect(tool?.annotations).toEqual(expect.objectContaining({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }));
    // Nothing that sets a price, a company, a user or an order number.
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["customer_id", "customer_name", "items", "order_date"]);
    expect(Object.keys(tool?.inputSchema.properties ?? {}).join(" ")).not.toMatch(/sql|price|org|company|user|tenant|order_id/i);
    // The description tells the model when to use it, that it makes a new order each time, and how to recover.
    expect(tool?.description).toMatch(/Use it only when the user asks/);
    expect(tool?.description).toMatch(/NEW order every time/);
    expect(tool?.description).toMatch(/may or may not have been saved/);
  });

  it("refuses properties it does not know, instead of silently dropping them", async () => {
    // A model that sends a price must be told it cannot set one.
    const sneaky = await create({ customer_id: 1, items: [{ product_id: 1, quantity: 1, unit_price: 0.01 }] });
    expect(sneaky.result?.isError).toBe(true);
    expect(text(sneaky)).toMatch(/unit_price/);
    const company = await create({ customer_id: 1, org_id: erin.orgId, items: [{ product_id: 1, quantity: 1 }] });
    expect(company.result?.isError).toBe(true);
    expect(text(company)).toMatch(/org_id/);
  });
});

describe("creating an order", () => {
  it.each(LANES)("saves the order and its lines together, at the catalog prices (%s clients)", async (lane) => {
    const [customer] = await customers(dave.orgId);
    const [first, second] = await products(dave.orgId);
    const ordersBefore = await count("orders", dave.orgId);
    const itemsBefore = await count("order_items", dave.orgId);

    const reply = await callTool(
      lane,
      "create_order",
      { customer_id: customer.customer_id, items: [{ product_id: first.product_id, quantity: 3 }, { product_id: second.product_id, quantity: 2 }] },
      sendAs(dave),
    );
    const { order } = structured<Created>(reply);

    expect(order.customer_id).toBe(customer.customer_id);
    expect(order.customer).toBe(customer.name);
    expect(order.order_date).toBe(today());
    expect(order.lines.map((l) => [l.line_no, l.product_id, l.product, l.quantity, l.unit_price])).toEqual([
      [1, first.product_id, first.name, 3, first.list_price],
      [2, second.product_id, second.name, 2, second.list_price],
    ]);
    expect(order.units).toBe(5);
    expect(order.total).toBeCloseTo(first.list_price * 3 + second.list_price * 2, 2);

    // What is stored is what was reported, one order and two lines more than before.
    expect(await count("orders", dave.orgId)).toBe(ordersBefore + 1);
    expect(await count("order_items", dave.orgId)).toBe(itemsBefore + 2);
    expect(await storedLines(dave.orgId, order.order_id)).toEqual(
      order.lines.map((l) => ({ line_no: l.line_no, product_id: l.product_id, quantity: l.quantity, unit_price: l.unit_price })),
    );
    expect(text(reply)).toContain(`Created order ${order.order_id} for ${customer.name}`);
  });

  it("numbers orders one after another within the company", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const before = await asOwner(async (c) => (await c.query("SELECT max(order_id)::int AS n FROM orders WHERE org_id = $1", [dave.orgId])).rows[0].n as number);
    const one = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }] }));
    const two = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }] }));
    expect([one.order.order_id, two.order.order_id]).toEqual([before + 1, before + 2]);
  });

  it("takes the customer and products by exact name, in any letter case", async () => {
    const [customer] = await customers(dave.orgId);
    const [first, second] = await products(dave.orgId);
    const reply = await create({
      customer_name: `  ${customer.name.toUpperCase()}  `,
      items: [{ product_name: first.name.toLowerCase(), quantity: 1 }, { product_id: second.product_id, quantity: 2 }],
    });
    const { order } = structured<Created>(reply);
    expect(order.customer_id).toBe(customer.customer_id);
    expect(order.lines.map((l) => l.product_id)).toEqual([first.product_id, second.product_id]);
  });

  it("accepts a past date, and records it", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const { order } = structured<Created>(await create({ customer_id: customer.customer_id, order_date: "2026-01-15", items: [{ product_id: product.product_id, quantity: 1 }] }));
    expect(order.order_date).toBe("2026-01-15");
    const stored = await asOwner(async (c) => (await c.query("SELECT to_char(order_date, 'YYYY-MM-DD') AS d FROM orders WHERE org_id = $1 AND order_id = $2", [dave.orgId, order.order_id])).rows[0].d);
    expect(stored).toBe("2026-01-15");
  });

  it("can hold every product in one order, and adds the total in whole cents", async () => {
    const [customer] = await customers(dave.orgId);
    const all = await products(dave.orgId);
    expect(all).toHaveLength(16);
    const { order } = structured<Created>(
      await create({ customer_id: customer.customer_id, items: all.map((p, i) => ({ product_id: p.product_id, quantity: i + 1 })) }),
    );
    expect(order.lines).toHaveLength(16);
    const stored = await asOwner(async (c) =>
      (await c.query("SELECT sum(quantity * unit_price)::text AS total FROM order_items WHERE org_id = $1 AND order_id = $2", [dave.orgId, order.order_id])).rows[0].total as string,
    );
    // Exactly what the database adds up, not a rounded float.
    expect(order.total.toFixed(2)).toBe(Number(stored).toFixed(2));
  });
});

describe("the price is copied, not linked (step 5's design)", () => {
  it("charges today's list price, and keeps it on the sale when the list price changes", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const price = (value: number) => asOwner((c) => c.query("UPDATE products SET list_price = $3 WHERE org_id = $1 AND product_id = $2", [dave.orgId, product.product_id, value]));

    await price(4.0);
    const first = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 2 }] }));
    expect(first.order.lines[0].unit_price).toBe(4);

    await price(5.5);
    const second = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 2 }] }));
    expect(second.order.lines[0].unit_price).toBe(5.5);

    // The first sale still says 4.00: raising a price never rewrites past revenue.
    expect((await storedLines(dave.orgId, first.order.order_id))[0].unit_price).toBe(4);
    expect(first.order.total).toBe(8);
    expect(second.order.total).toBe(11);
    await price(product.list_price);
  });

  it("cannot be given a price by the caller", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const before = await count("orders", dave.orgId);
    const reply = await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1, unit_price: 0.01 }] });
    expect(reply.result?.isError).toBe(true);
    expect(await count("orders", dave.orgId)).toBe(before);
  });
});

describe("validation: a clear, recoverable error, and nothing saved", () => {
  // Each case is refused with a message that says what to fix, and the order and
  // line counts are exactly as they were.
  const cases: Array<[string, (c: number, p: number) => Record<string, unknown>, RegExp]> = [
    ["no customer", (_c, p) => ({ items: [{ product_id: p, quantity: 1 }] }), /Say which customer/],
    ["both customer_id and customer_name", (c, p) => ({ customer_id: c, customer_name: "x", items: [{ product_id: p, quantity: 1 }] }), /not both/],
    ["a line with no product", (c) => ({ customer_id: c, items: [{ quantity: 1 }] }), /items\[0\]: say which product/],
    ["a line with both product_id and product_name", (c, p) => ({ customer_id: c, items: [{ product_id: p, product_name: "x", quantity: 1 }] }), /items\[0\]: give product_id or product_name, not both/],
    ["quantity 0", (c, p) => ({ customer_id: c, items: [{ product_id: p, quantity: 0 }] }), /quantity must be at least 1/],
    ["a negative quantity", (c, p) => ({ customer_id: c, items: [{ product_id: p, quantity: -2 }] }), /quantity must be at least 1/],
    ["a fractional quantity", (c, p) => ({ customer_id: c, items: [{ product_id: p, quantity: 1.5 }] }), /whole number/],
    ["a huge quantity", (c, p) => ({ customer_id: c, items: [{ product_id: p, quantity: 1001 }] }), /1000 units per line at most/],
    ["no lines", (c) => ({ customer_id: c, items: [] }), /at least one line/],
    ["too many lines", (c, p) => ({ customer_id: c, items: Array.from({ length: 21 }, () => ({ product_id: p, quantity: 1 })) }), /20 at most/],
    ["a date in the future", (c, p) => ({ customer_id: c, order_date: "2999-01-01", items: [{ product_id: p, quantity: 1 }] }), /in the future/],
    ["a date long ago", (c, p) => ({ customer_id: c, order_date: "1999-12-31", items: [{ product_id: p, quantity: 1 }] }), /too long ago/],
    ["a date that does not exist", (c, p) => ({ customer_id: c, order_date: "2026-02-31", items: [{ product_id: p, quantity: 1 }] }), /does not exist/],
    ["a date in words", (c, p) => ({ customer_id: c, order_date: "yesterday", items: [{ product_id: p, quantity: 1 }] }), /YYYY-MM-DD/],
    ["a customer that does not exist", (_c, p) => ({ customer_id: 987654, items: [{ product_id: p, quantity: 1 }] }), /Customer 987654 was not found/],
    ["a customer name that does not exist", (_c, p) => ({ customer_name: "Nobody Traders", items: [{ product_id: p, quantity: 1 }] }), /Customer "Nobody Traders" was not found/],
    ["a product that does not exist", (c) => ({ customer_id: c, items: [{ product_id: 987654, quantity: 1 }] }), /Product not found: product_id 987654/],
    ["a product name that does not exist", (c) => ({ customer_id: c, items: [{ product_name: "Moon Cheese", quantity: 1 }] }), /Product not found: "Moon Cheese"/],
    ["the same product on two lines", (c, p) => ({ customer_id: c, items: [{ product_id: p, quantity: 1 }, { product_id: p, quantity: 2 }] }), /more than one line/],
  ];

  it.each(cases)("refuses %s", async (_label, build, expected) => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const ordersBefore = await count("orders", dave.orgId);
    const itemsBefore = await count("order_items", dave.orgId);

    const reply = await create(build(customer.customer_id, product.product_id));

    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(expected);
    expect(await count("orders", dave.orgId)).toBe(ordersBefore);
    expect(await count("order_items", dave.orgId)).toBe(itemsBefore);
  });

  it("names the same product given by id and by name as one product", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const reply = await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }, { product_name: product.name, quantity: 1 }] });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain(`"${product.name}" is on more than one line`);
  });

  it("reports every problem at once, so one retry can fix them all", async () => {
    const [product] = await products(dave.orgId);
    const reply = await create({ customer_id: 987654, items: [{ product_id: product.product_id, quantity: 1 }, { product_id: product.product_id, quantity: 1 }, { product_name: "Moon Cheese", quantity: 1 }] });
    const message = text(reply);
    expect(message).toMatch(/Customer 987654 was not found/);
    expect(message).toMatch(/Product not found: "Moon Cheese"/);
    expect(message).toMatch(/more than one line/);
    expect(message).toMatch(/call create_order again/);
  });

  it("asks for the id when a name matches two customers", async () => {
    await asOwner((c) =>
      c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Twin Name', 'twin1@example.test', 'Lahore'), ($1, 'Twin Name', 'twin2@example.test', 'Karachi')", [dave.orgId]),
    );
    try {
      const [product] = await products(dave.orgId);
      const reply = await create({ customer_name: "twin name", items: [{ product_id: product.product_id, quantity: 1 }] });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toMatch(/More than one customer is called "twin name"/);
    } finally {
      await asOwner((c) => c.query("DELETE FROM customers WHERE org_id = $1 AND name = 'Twin Name'", [dave.orgId]));
    }
  });

  it("gives a company with no customers or products the same plain 'not found'", async () => {
    const reply = await create({ customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }, frank);
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/Customer 1 was not found/);
    expect(text(reply)).toMatch(/Product not found: product_id 1/);
    expect(await count("orders", frank.orgId)).toBe(0);
  });
});

describe("another company's customers and products look exactly like ones that do not exist", () => {
  it("answers the same for a customer or product of another company as for a made-up id", async () => {
    const [mine] = await customers(dave.orgId);
    const [myProduct] = await products(dave.orgId);
    const [theirCustomer] = await customers(erin.orgId);
    const [theirProduct] = await products(erin.orgId);
    // Identity ids are numbered across all companies, so these ids are really erin's.
    expect((await customers(dave.orgId)).some((c) => c.customer_id === theirCustomer.customer_id)).toBe(false);
    expect((await products(dave.orgId)).some((p) => p.product_id === theirProduct.product_id)).toBe(false);

    const sameShape = (message: string) => message.replace(/\d+/g, "N");

    const hiddenCustomer = await create({ customer_id: theirCustomer.customer_id, items: [{ product_id: myProduct.product_id, quantity: 1 }] });
    const missingCustomer = await create({ customer_id: 987654, items: [{ product_id: myProduct.product_id, quantity: 1 }] });
    expect(hiddenCustomer.result?.isError).toBe(true);
    expect(sameShape(text(hiddenCustomer))).toBe(sameShape(text(missingCustomer)));

    const hiddenProduct = await create({ customer_id: mine.customer_id, items: [{ product_id: theirProduct.product_id, quantity: 1 }] });
    const missingProduct = await create({ customer_id: mine.customer_id, items: [{ product_id: 987654, quantity: 1 }] });
    expect(hiddenProduct.result?.isError).toBe(true);
    expect(sameShape(text(hiddenProduct))).toBe(sameShape(text(missingProduct)));

    // The same goes for names that exist only in the other company.
    await asOwner((c) => c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Erin Only Stores', 'only@erin.test', 'Quetta')", [erin.orgId]));
    const byName = await create({ customer_name: "Erin Only Stores", items: [{ product_id: myProduct.product_id, quantity: 1 }] });
    expect(byName.result?.isError).toBe(true);
    expect(text(byName)).toMatch(/was not found/);
  });

  it("writes only into the caller's company", async () => {
    const [customer] = await customers(dave.orgId);
    const [product] = await products(dave.orgId);
    const erinOrders = await count("orders", erin.orgId);
    const erinItems = await count("order_items", erin.orgId);
    const daveOrders = await count("orders", dave.orgId);

    const { order } = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }] }));

    expect(await count("orders", dave.orgId)).toBe(daveOrders + 1);
    expect(await count("orders", erin.orgId)).toBe(erinOrders);
    expect(await count("order_items", erin.orgId)).toBe(erinItems);
    // Visible to its own company through list_orders, and to nobody else.
    const mine = await callTool("modern", "list_orders", { limit: 1 }, sendAs(dave));
    expect((mine.result?.structuredContent as unknown as { orders: { order_id: number }[] }).orders[0].order_id).toBe(order.order_id);
    const theirs = await callTool("modern", "list_orders", { limit: 50 }, sendAs(erin));
    const theirIds = (theirs.result?.structuredContent as unknown as { orders: { order_id: number }[] }).orders.map((o) => o.order_id);
    expect(theirIds).not.toContain(order.order_id);
  });
});

describe("all or nothing", () => {
  it("leaves no order and no lines behind when saving a line fails halfway", async () => {
    const [customer] = await customers(erin.orgId);
    const [first, second] = await products(erin.orgId);
    // A trigger that refuses any line with quantity 777: the first line saves, the second fails.
    await asOwner(async (c) => {
      await c.query("CREATE FUNCTION fail_on_777() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted failure'; END $$");
      await c.query("CREATE TRIGGER fail_on_777 BEFORE INSERT ON order_items FOR EACH ROW WHEN (NEW.quantity = 777) EXECUTE FUNCTION fail_on_777()");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ordersBefore = await count("orders", erin.orgId);
      const itemsBefore = await count("order_items", erin.orgId);

      const reply = await create({ customer_id: customer.customer_id, items: [{ product_id: first.product_id, quantity: 1 }, { product_id: second.product_id, quantity: 777 }] }, erin);

      expect(reply.result?.isError).toBe(true);
      // Neither the order nor its first line was kept.
      expect(await count("orders", erin.orgId)).toBe(ordersBefore);
      expect(await count("order_items", erin.orgId)).toBe(itemsBefore);
      // The model is told the outcome is unknown and how to check, and sees no internals.
      expect(text(reply)).toMatch(/may or may not have been saved/);
      expect(text(reply)).toMatch(/list_orders/);
      expect(text(reply)).not.toMatch(/planted failure|trigger|fail_on_777/);
      expect(logged).toHaveBeenCalled();
    } finally {
      await asOwner(async (c) => {
        await c.query("DROP TRIGGER IF EXISTS fail_on_777 ON order_items");
        await c.query("DROP FUNCTION IF EXISTS fail_on_777()");
      });
    }
    // The same order works once the failure is gone, and takes the number the failed one never used.
    const { order } = structured<Created>(await create({ customer_id: customer.customer_id, items: [{ product_id: first.product_id, quantity: 1 }, { product_id: second.product_id, quantity: 777 }] }, erin));
    expect(order.lines).toHaveLength(2);
  });

  it("hides the connection details when the database is unreachable, and says nothing was done", async () => {
    const [customer] = await customers(erin.orgId);
    const [product] = await products(erin.orgId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const saved = env.HYPERDRIVE;
    Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: "postgres://postgres:secret-password@127.0.0.1:1/postgres" }, configurable: true, writable: true });
    try {
      const reply = await create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }] }, erin);
      expect(reply.result?.isError).toBe(true);
      // The plan check needs the database first, so the server can now say for certain.
      expect(text(reply)).toContain("Could not check your company's plan");
      expect(text(reply)).toMatch(/Nothing was done/);
      expect(text(reply)).not.toContain("secret-password");
      expect(text(reply)).not.toContain("127.0.0.1");
      expect(logged).toHaveBeenCalled();
    } finally {
      Object.defineProperty(env, "HYPERDRIVE", { value: saved, configurable: true, writable: true });
      vi.restoreAllMocks();
    }
  });
});

describe("two orders at the same moment", () => {
  it("never share an order number, and none is lost", async () => {
    const [customer] = await customers(erin.orgId);
    const [product] = await products(erin.orgId);
    const before = await asOwner(async (c) => (await c.query("SELECT max(order_id)::int AS n FROM orders WHERE org_id = $1", [erin.orgId])).rows[0].n as number);
    const ordersBefore = await count("orders", erin.orgId);

    const replies = await Promise.all(
      Array.from({ length: 8 }, () => create({ customer_id: customer.customer_id, items: [{ product_id: product.product_id, quantity: 1 }] }, erin)),
    );
    const ids = replies.map((reply) => structured<Created>(reply).order.order_id).sort((a, b) => a - b);

    expect(ids).toEqual(Array.from({ length: 8 }, (_, i) => before + 1 + i));
    expect(await count("orders", erin.orgId)).toBe(ordersBefore + 8);
  });
});
