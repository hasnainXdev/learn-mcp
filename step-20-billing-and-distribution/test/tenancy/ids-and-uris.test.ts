import { describe, expect, it } from "vitest";
import { encodeCursor } from "../../src/sales/orders";
import { asOwner } from "../db-helpers";
import { BRAVO_ORDER_IDS, buildWorld, call, expectNoneOf, markersOf, raw, text, validIdsOf, wasRefused } from "./world";

// Company A guesses company B's order ids, customer ids, product ids and URIs, and
// asks for resources and prompts by name. Every attempt must come back empty,
// refused, or answered for A alone, and never confirm that B has the thing.

const world = await buildWorld();
const { A, B, enterprise } = world;
const bravo = markersOf(world, "B");

describe("guessed order ids", () => {
  it("are real: B really has these orders, and A really does not", async () => {
    const inB = await enterprise.admin(async (c) => (await c.query("SELECT order_id FROM orders WHERE org_id = $1 AND order_id >= 90000", [B.orgId])).rowCount);
    const inA = await asOwner(async (c) => (await c.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id >= 90000", [A.orgId])).rowCount);
    expect([inB, inA]).toEqual([BRAVO_ORDER_IDS.length, 0]);
  });

  it("a cursor holding B's order id and B's company is refused", async () => {
    for (const id of BRAVO_ORDER_IDS) {
      const cursor = encodeCursor({ d: "2026-06-16", id, o: B.orgId, u: B.admin.userId });
      const reply = await call(A.admin, "list_orders", { cursor });
      expect(reply.result?.isError, `order ${id}`).toBe(true);
      expect(text(reply)).toMatch(/different person or company/);
      expectNoneOf(reply, bravo, "cursor for B's order");
    }
  });

  it("a cursor with A's own company but B's order id only moves through A's own orders", async () => {
    const cursor = encodeCursor({ d: "2026-06-16", id: BRAVO_ORDER_IDS[0], o: A.orgId, u: A.admin.userId });
    const reply = await call(A.admin, "list_orders", { cursor, limit: 50 });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    const orders = (reply.result?.structuredContent as { orders: { order_id: number }[] }).orders;
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.every((o) => o.order_id < 90_000)).toBe(true);
    expectNoneOf(reply, bravo, "forged cursor");
  });

  it("a cursor that A's colleague made is refused for A", async () => {
    const first = await call(A.member, "list_orders", { limit: 5 });
    const cursor = (first.result?.structuredContent as { next_cursor: string }).next_cursor;
    const reply = await call(A.admin, "list_orders", { cursor });
    expect(reply.result?.isError).toBe(true);
  });

  it("filters built from B's order dates and names find nothing", async () => {
    for (const filter of [{ from_date: "2026-06-15", to_date: "2026-06-15", customer: "Bravo" }, { product: "Bravo Secret Gadget 3" }]) {
      const reply = await call(A.admin, "list_orders", filter);
      expect((reply.result?.structuredContent as { count: number }).count, JSON.stringify(filter)).toBe(0);
    }
  });
});

describe("guessed customer and product ids", () => {
  it("B's customer and product ids are refused in the same words as ids that exist nowhere", async () => {
    const bravoIds = await enterprise.admin(async (c) => ({
      customers: (await c.query("SELECT customer_id AS id FROM customers WHERE org_id = $1 AND name LIKE 'Bravo%' ORDER BY 1", [B.orgId])).rows.map((r) => r.id as number),
      products: (await c.query("SELECT product_id AS id FROM products WHERE org_id = $1 AND name LIKE 'Bravo%' ORDER BY 1", [B.orgId])).rows.map((r) => r.id as number),
    }));
    const aIds = await asOwner(async (c) => ({
      customers: new Set((await c.query("SELECT customer_id AS id FROM customers WHERE org_id = $1", [A.orgId])).rows.map((r) => r.id as number)),
      products: new Set((await c.query("SELECT product_id AS id FROM products WHERE org_id = $1", [A.orgId])).rows.map((r) => r.id as number)),
    }));
    // Ids A does not have: guesses at B's rows, and a number nobody has.
    const missingCustomers = bravoIds.customers.filter((id) => !aIds.customers.has(id));
    const missingProducts = bravoIds.products.filter((id) => !aIds.products.has(id));
    expect(missingCustomers.length).toBeGreaterThan(0);
    expect(missingProducts.length).toBeGreaterThan(0);

    const own = await validIdsOf(A.orgId);
    const normalize = (message: string, ...numbers: number[]) => numbers.reduce((m, n) => m.replaceAll(String(n), "N"), message);
    for (const id of missingCustomers) {
      const real = text(await call(A.admin, "create_order", { customer_id: id, items: [{ product_id: own.product, quantity: 1 }] }));
      const nowhere = text(await call(A.admin, "create_order", { customer_id: 888_888, items: [{ product_id: own.product, quantity: 1 }] }));
      expect(real).toMatch(/not found/);
      expect(normalize(real, id)).toBe(normalize(nowhere, 888_888));
    }
    for (const id of missingProducts) {
      const real = text(await call(A.admin, "create_order", { customer_id: own.customer, items: [{ product_id: id, quantity: 1 }] }));
      const nowhere = text(await call(A.admin, "create_order", { customer_id: own.customer, items: [{ product_id: 777_777, quantity: 1 }] }));
      expect(real).toMatch(/not found/i);
      expect(normalize(real, id)).toBe(normalize(nowhere, 777_777));
    }
  });
});

describe("resources and prompts", () => {
  // Since step 10 the server also offers one resource TEMPLATE: skill://{+path}, the address
  // of every skill file. The skill files are covered in test/skills.test.ts (each company
  // gets only its own playbook; no address holds a company id).
  // Since step 9 the server offers exactly three resources: the fixed screens
  // (ui://stockroom/*.html). They hold no data and no company, and are the same for
  // everyone; test/widgets.test.ts checks that. Nothing else may appear: no templates,
  // no prompts, and no resource named after a company. A new one fails the test below
  // and says which list to cover.
  const lanes = ["modern", "legacy"] as const;
  const SCREENS = ["ui://stockroom/dashboard.html", "ui://stockroom/order-form.html", "ui://stockroom/orders-table.html", "ui://stockroom/plan.html", "ui://stockroom/sales-chart.html", "ui://stockroom/task-status.html"];

  it.each(lanes)("lists to A only the fixed screens, the one skill template and no prompts (%s clients)", async (lane) => {
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const answer = await raw(A.admin, method, {}, { lane });
      expectNoneOf(answer.body, bravo, method);
      if (method === "resources/list") {
        const listed = [...answer.body.matchAll(/"uri"\s*:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
        expect(listed, "resources/list now offers something new: add tenant tests for it in this file").toEqual(SCREENS);
      } else {
        if (method === "prompts/list") {
          expect(/"prompts"\s*:\s*\[\s*\{/.test(answer.body), `${method} now offers something: add tenant tests for it in this file`).toBe(false);
        } else {
          const templates = [...answer.body.matchAll(/"uriTemplate"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
          expect(templates, `${method} now offers something new: add tenant tests for it in this file`).toEqual(["skill://{+path}"]);
        }
      }
    }
  });

  const uris = [
    () => `note://org:${B.orgId}/1`,
    () => `stockroom://orders/${BRAVO_ORDER_IDS[0]}`,
    () => `stockroom://org/${B.orgId}/settings`,
    () => `org:${B.orgId}:settings`,
    () => `ui://stockroom/${B.orgId}/dashboard`,
    () => `file:///org/${B.orgId}/orders.csv`,
    () => `https://example.com/mcp?org=${B.orgId}`,
    () => "stockroom://customers/Bravo%20Secret%20Bazaar%201",
    () => `postgres://stockroom/${B.orgId}/orders`,
  ];

  it.each(lanes)("refuses every guessed resource URI of B's, and says nothing of B (%s clients)", async (lane) => {
    for (const make of uris) {
      const uri = make();
      const answer = await raw(A.admin, "resources/read", { uri }, { lane });
      expect(wasRefused(answer), `resources/read ${uri} was answered: ${answer.body.slice(0, 200)}`).toBe(true);
      expect(answer.body).not.toMatch(/"contents"\s*:\s*\[\s*\{/);
      // The refusal does not echo B's id back or say that anything of B's exists.
      expectNoneOf(answer.body.replaceAll(uri, ""), bravo, `resources/read ${uri}`);
    }
  });

  it.each(lanes)("refuses prompts by name, including ones named after B (%s clients)", async (lane) => {
    for (const name of ["anything", `org:${B.orgId}:welcome`, "bravo_report", "list_orders"]) {
      const answer = await raw(A.admin, "prompts/get", { name, arguments: { org_id: B.orgId } }, { lane });
      expect(wasRefused(answer), `prompts/get ${name} was answered: ${answer.body.slice(0, 200)}`).toBe(true);
      expect(answer.body).not.toMatch(/"messages"\s*:\s*\[\s*\{/);
      expectNoneOf(answer.body.replaceAll(name, ""), bravo, `prompts/get ${name}`);
    }
  });

  it("subscriptions and completions cannot be used to look at B either", async () => {
    for (const [method, params] of [
      ["resources/subscribe", { uri: `note://org:${B.orgId}/1` }],
      ["completion/complete", { ref: { type: "ref/resource", uri: `note://org:${B.orgId}/{id}` }, argument: { name: "id", value: "" } }],
    ] as const) {
      const answer = await raw(A.admin, method, params);
      expect(wasRefused(answer), method).toBe(true);
      expectNoneOf(answer.body, bravo, method);
    }
  });
});
