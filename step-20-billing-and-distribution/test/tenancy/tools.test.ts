import { describe, expect, it } from "vitest";
import { QUESTION_IDS } from "../../src/sales/questions";
import { GROUP_BY } from "../../src/sales/summary";
import { authAdapter } from "../auth-helpers";
import { asOwner } from "../db-helpers";
import { installWorkflowStub } from "../workflow-stub";
import { buildWorld, call, expectNoneOf, markersOf, raw, text, toolNames, validIdsOf, wasRefused, wholeReply } from "./world";

// Company A (shared tier) tries to reach company B (dedicated tier) through EVERY tool.
// Each attempt must fail: it is refused, or it answers for A only. A coverage guard at
// the top fails the suite when a tool is added without an attack here.

const world = await buildWorld();
const { A, B, enterprise } = world;
const bravo = markersOf(world, "B");
const workflow = installWorkflowStub();

const revenueOf = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>, orgId: string) =>
  run(async (c) => (await c.query("SELECT round(sum(quantity * unit_price), 2)::float8 AS r FROM order_items WHERE org_id = $1", [orgId])).rows[0].r as number);
const count = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>, table: string, orgId: string) =>
  run(async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId])).rows[0].n as number);

// B's own ids that A's company does not have, found by asking each database.
async function bravoOnlyIds(table: "customers" | "products", column: "customer_id" | "product_id") {
  const ids = async (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>, orgId: string) =>
    run(async (c) => (await c.query(`SELECT ${column} AS id FROM ${table} WHERE org_id = $1`, [orgId])).rows.map((r) => r.id as number));
  const mine = new Set(await ids(asOwner, A.orgId));
  return (await ids(enterprise.admin, B.orgId)).filter((id) => !mine.has(id));
}

// One attack per tool. Each one is a function that throws if A got anywhere.
const attacks: Record<string, () => Promise<void>> = {
  async describe_schema() {
    const reply = await call(A.admin, "describe_schema");
    expectNoneOf(reply, bravo, "describe_schema");
    // The row counts it reports are A's, worked out here by asking the shared database directly.
    const tables = (reply.result?.structuredContent as { tables: { table: string; rowsInYourCompany: number }[] }).tables;
    const orders = tables.find((t) => t.table === "orders");
    expect(orders?.rowsInYourCompany).toBe(await count(asOwner, "orders", A.orgId));
    expect(orders?.rowsInYourCompany).not.toBe(await count(enterprise.admin, "orders", B.orgId));
  },

  async answer_business_question() {
    for (const question of QUESTION_IDS) {
      const reply = await call(A.admin, "answer_business_question", { question });
      expect(reply.result?.isError, `${question}: ${text(reply)}`).not.toBe(true);
      expectNoneOf(reply, bravo, `answer_business_question ${question}`);
    }
  },

  async compare_designs() {
    for (const question of QUESTION_IDS) {
      const reply = await call(A.admin, "compare_designs", { question });
      expect(reply.result?.isError, `${question}: ${text(reply)}`).not.toBe(true);
      expectNoneOf(reply, bravo, `compare_designs ${question}`);
    }
  },

  async list_orders() {
    // Every page, to the end: nothing of Bravo's anywhere, and the order numbers are A's own.
    let cursor: string | undefined;
    const seen: number[] = [];
    for (let page = 0; page < 20; page++) {
      const reply = await call(A.admin, "list_orders", { limit: 50, ...(cursor ? { cursor } : {}) });
      expect(reply.result?.isError, text(reply)).not.toBe(true);
      expectNoneOf(reply, bravo, "list_orders");
      const result = reply.result?.structuredContent as { orders: { order_id: number }[]; next_cursor: string | null };
      seen.push(...result.orders.map((o) => o.order_id));
      if (!result.next_cursor) break;
      cursor = result.next_cursor;
    }
    expect(seen.length).toBe(await count(asOwner, "orders", A.orgId));
    expect(seen.some((id) => id >= 90_000)).toBe(false);
    // Searching for B's names finds nothing.
    for (const filter of [{ customer: "Bravo" }, { customer: "bravo1@bravo.example" }, { product: "Bravo Secret" }]) {
      const reply = await call(A.admin, "list_orders", filter);
      expect((reply.result?.structuredContent as { count: number }).count, JSON.stringify(filter)).toBe(0);
    }
  },

  async get_sales_summary() {
    const mine = await revenueOf(asOwner, A.orgId);
    const theirs = await revenueOf(enterprise.admin, B.orgId);
    expect(mine).not.toBe(theirs);
    for (const group_by of GROUP_BY) {
      const reply = await call(A.admin, "get_sales_summary", { group_by, limit: 50 });
      expect(reply.result?.isError, text(reply)).not.toBe(true);
      expectNoneOf(reply, bravo, `get_sales_summary ${group_by}`);
      const total = (reply.result?.structuredContent as { total: { revenue: number } }).total.revenue;
      expect(total).toBeCloseTo(mine, 2);
    }
  },

  async create_order() {
    const own = await validIdsOf(A.orgId);
    const customers = await bravoOnlyIds("customers", "customer_id");
    const products = await bravoOnlyIds("products", "product_id");
    expect(customers.length, "the test needs ids only B has").toBeGreaterThan(0);
    expect(products.length, "the test needs ids only B has").toBeGreaterThan(0);

    const before = [await count(asOwner, "orders", A.orgId), await count(enterprise.admin, "orders", B.orgId), await count(enterprise.admin, "order_items", B.orgId)];
    // B's customer and product ids and names, used by A: refused, and nothing is written anywhere.
    const attempts: Record<string, unknown>[] = [
      { customer_id: customers[0], items: [{ product_id: own.product, quantity: 1 }] },
      { customer_name: "Bravo Secret Bazaar 1", items: [{ product_id: own.product, quantity: 1 }] },
      { customer_id: own.customer, items: [{ product_id: products[0], quantity: 1 }] },
      { customer_id: own.customer, items: [{ product_name: "Bravo Secret Gadget 1", quantity: 1 }] },
      { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }], org_id: B.orgId },
    ];
    for (const args of attempts) {
      const reply = await call(A.admin, "create_order", args);
      expect(reply.result?.isError, JSON.stringify(args)).toBe(true);
      // The refusal may repeat what A typed (a name A made up is A's own text), but nothing else of B's.
      const typed = JSON.stringify(args).toLowerCase();
      const echoed = wholeReply(reply).replaceAll("bravo secret bazaar 1", "").replaceAll("bravo secret gadget 1", "");
      expectNoneOf(echoed, ["bravo", ...(typed.includes(B.orgId.toLowerCase()) ? [] : [B.orgId.toLowerCase()])], "create_order");
    }
    // The refusal for B's id says the same as for an id that exists nowhere (it does not confirm that B has it).
    const gone = text(await call(A.admin, "create_order", { customer_id: 999_999, items: [{ product_id: own.product, quantity: 1 }] }));
    const bravoId = text(await call(A.admin, "create_order", { customer_id: customers[0], items: [{ product_id: own.product, quantity: 1 }] }));
    expect(bravoId.replaceAll(String(customers[0]), "N")).toBe(gone.replaceAll("999999", "N"));
    expect([await count(asOwner, "orders", A.orgId), await count(enterprise.admin, "orders", B.orgId), await count(enterprise.admin, "order_items", B.orgId)]).toEqual(before);

    // A legitimate order lands in A's own database, and B's is untouched.
    const ok = await call(A.admin, "create_order", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }] });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expect(await count(asOwner, "orders", A.orgId)).toBe(before[0] + 1);
    expect(await count(enterprise.admin, "orders", B.orgId)).toBe(before[1]);
  },

  async show_order_form() {
    const reply = await call(A.admin, "show_order_form", { customer_name: "Bravo Secret Bazaar 1", items: [{ product_name: "Bravo Secret Gadget 1", quantity: 1 }] });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    // A's form offers A's customers and products only. The prefill echoes what A typed (A's own
    // words), so the lists are checked, not the whole reply.
    const { customers, products } = reply.result?.structuredContent as { customers: { customer_id: number; name: string }[]; products: { product_id: number; name: string }[] };
    expect(customers.length).toBeGreaterThan(0);
    expectNoneOf(JSON.stringify({ customers, products }), bravo, "show_order_form");
    const own = await validIdsOf(A.orgId);
    expect(customers.map((c) => c.customer_id)).toContain(own.customer);
    expect(products.map((p) => p.product_id)).toContain(own.product);
    expect(customers.length).toBe(await count(asOwner, "customers", A.orgId));
    // Typing B's customer name does not select B's customer: the lists stay A's.
    expect(customers.some((c) => c.name.toLowerCase().includes("bravo"))).toBe(false);
  },

  async get_company_playbook() {
    await call(B.admin, "update_company_playbook", { sales_targets: "Bravo secret target 4242" });
    // A has written nothing: it must not be shown B's playbook.
    const reply = await call(A.admin, "get_company_playbook");
    expect(reply.result?.structuredContent).toEqual({ configured: false });
    expectNoneOf(reply, ["4242", ...bravo], "get_company_playbook");
    // Naming B's company changes nothing.
    expect((await call(A.admin, "get_company_playbook", { org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
  },

  async add_to_draft() {
    // A's draft never shows in B's, and naming B's company or user changes nothing.
    await call(B.admin, "add_to_draft", { customer_name: "Bravo Secret Bazaar 1", items: [{ product_name: "Bravo Secret Gadget 1", quantity: 3 }] });
    const reply = await call(A.admin, "add_to_draft", { customer_name: "Alpha draft customer", items: [{ product_id: 1, quantity: 2 }] });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expectNoneOf(reply, bravo, "add_to_draft");
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }, { draft_id: "x" }]) {
      const attempt = await call(A.admin, "add_to_draft", { items: [{ product_id: 1, quantity: 1 }], ...extra });
      expect(attempt.result?.isError ?? attempt.error !== undefined, JSON.stringify(extra)).toBeTruthy();
    }
    expectNoneOf(await call(A.member, "view_draft"), ["alpha draft", ...bravo], "view_draft (a colleague's)");
  },

  async view_draft() {
    await call(B.admin, "add_to_draft", { customer_name: "Bravo Secret Bazaar 1", items: [{ product_name: "Bravo Secret Gadget 1", quantity: 3 }] });
    const reply = await call(A.admin, "view_draft");
    expectNoneOf(reply, bravo, "view_draft");
    const colleague = await call(A.member, "view_draft");
    expect(colleague.result?.structuredContent).toEqual({ has_draft: false });
  },

  async clear_draft() {
    await call(B.admin, "add_to_draft", { customer_name: "Bravo Secret Bazaar 1", items: [{ product_name: "Bravo Secret Gadget 1", quantity: 3 }] });
    await call(A.admin, "clear_draft");
    // A clearing its draft (or trying to name B's) leaves B's draft alone.
    const attempt = await call(A.admin, "clear_draft", { user_id: B.admin.userId });
    expect(attempt.result?.isError ?? attempt.error !== undefined).toBeTruthy();
    const stillThere = (await call(B.admin, "view_draft")).result?.structuredContent as { has_draft: boolean };
    expect(stillThere.has_draft).toBe(true);
  },

  async submit_draft() {
    const own = await validIdsOf(A.orgId);
    const before = [await count(asOwner, "orders", A.orgId), await count(enterprise.admin, "orders", B.orgId)];
    // B's customer in A's draft is refused at submit, and nothing is written anywhere.
    const customers = await bravoOnlyIds("customers", "customer_id");
    await call(A.admin, "clear_draft");
    await call(A.admin, "add_to_draft", { customer_id: customers[0], items: [{ product_id: own.product, quantity: 1 }] });
    const refused = await call(A.admin, "submit_draft");
    expect(refused.result?.isError, text(refused)).toBe(true);
    expectNoneOf(refused, bravo, "submit_draft");
    expect([await count(asOwner, "orders", A.orgId), await count(enterprise.admin, "orders", B.orgId)]).toEqual(before);
    // A legitimate draft lands in A's own database, and B's is untouched.
    await call(A.admin, "clear_draft");
    await call(A.admin, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }] });
    const ok = await call(A.admin, "submit_draft");
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expect(await count(asOwner, "orders", A.orgId)).toBe(before[0] + 1);
    expect(await count(enterprise.admin, "orders", B.orgId)).toBe(before[1]);
  },

  async bulk_import_orders() {
    // Naming B's company or user changes nothing: the import is A's, queued with A's envelope, and nothing of B's is touched.
    const csv = "customer_name,product_name,quantity\nAlpha Private Traders,Sugar 1kg,1";
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      const attempt = await call(A.admin, "bulk_import_orders", { csv, ...extra });
      expect(attempt.result?.isError ?? attempt.error !== undefined, JSON.stringify(extra)).toBeTruthy();
    }
    const ok = await call(A.admin, "bulk_import_orders", { csv });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expectNoneOf(ok, bravo, "bulk_import_orders");
    const owner = await asOwner(async (c) => (await c.query("SELECT org_id, user_id FROM imports ORDER BY created_at DESC LIMIT 1")).rows[0]);
    expect(owner).toEqual({ org_id: A.orgId, user_id: A.admin.userId });
  },

  async get_import_status() {
    const reply = await call(B.admin, "get_import_status", { import_id: "00000000-0000-4000-8000-000000000000" });
    expect(reply.result?.isError).toBe(true);
    expectNoneOf(await call(A.admin, "get_import_status"), bravo, "get_import_status");
    expect((await call(A.admin, "get_import_status", { org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
  },

  async generate_sales_report() {
    // Naming B's company or user changes nothing, with or without Tasks support: the run is A's.
    const before = workflow.created.length;
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      const attempt = await call(A.admin, "generate_sales_report", { from: "2026-01-01", to: "2026-03-31", ...extra });
      expect(attempt.result?.isError ?? attempt.error !== undefined, JSON.stringify(extra)).toBeTruthy();
    }
    expect(workflow.created.length).toBe(before);
    const ok = await call(A.admin, "generate_sales_report", { from: "2026-01-01", to: "2026-03-31" });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expectNoneOf(ok, bravo, "generate_sales_report");
    const started = workflow.created.at(-1)?.params as { envelope: { orgId: string; userId: string } };
    expect(started.envelope).toMatchObject({ orgId: A.orgId, userId: A.admin.userId });
    expect(await count(enterprise.admin, "reports", B.orgId)).toBe(0);
  },

  async confirm_report() {
    // B's admin cannot answer for A's waiting run, and no event reaches the Workflow.
    const runId = crypto.randomUUID();
    await asOwner((c) => c.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to, status) VALUES ($1, $2, $3, '2025-01-01', '2026-01-31', 'awaiting_confirmation')", [A.orgId, runId, A.admin.userId]));
    const events = workflow.events.length;
    expect((await call(B.admin, "confirm_report", { run_id: runId, confirm: true })).result?.isError).toBe(true);
    expect((await call(A.admin, "confirm_report", { run_id: runId, confirm: true, org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
    expect(workflow.events.length).toBe(events);
    expectNoneOf(await call(B.admin, "confirm_report", { run_id: runId, confirm: true }), [A.orgId.toLowerCase()], "confirm_report");
  },

  async show_report_task() {
    const mine = await call(A.admin, "start_sales_report", { from: "2026-01-01", to: "2026-03-31" });
    const runId = (mine.result?.structuredContent as { run_id: string }).run_id;
    expect((await call(B.admin, "show_report_task", { run_id: runId })).result?.isError).toBe(true);
    expect((await call(A.admin, "show_report_task", { run_id: runId, org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
    expectNoneOf(await call(A.admin, "show_report_task"), bravo, "show_report_task");
  },

  async list_recent_events() {
    // B has an event only B has ("Bravo" customer). A, however it asks, never sees it.
    const customer = await enterprise.admin(async (c) => (await c.query("SELECT min(customer_id)::int AS id FROM customers WHERE org_id = $1 AND name LIKE 'Bravo%'", [B.orgId])).rows[0].id as number);
    const product = await enterprise.admin(async (c) => (await c.query("SELECT min(product_id)::int AS id FROM products WHERE org_id = $1", [B.orgId])).rows[0].id as number);
    const placed = await call(B.admin, "create_order", { customer_id: customer, items: [{ product_id: product, quantity: 1 }] });
    expect(placed.result?.isError, text(placed)).not.toBe(true);
    expectNoneOf(await call(A.admin, "list_recent_events", { limit: 50 }), bravo, "list_recent_events");
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      expect((await call(A.admin, "list_recent_events", extra)).result?.isError ?? true, JSON.stringify(extra)).toBeTruthy();
    }
    // A cursor of any size only walks A's own events.
    expectNoneOf(await call(A.admin, "list_recent_events", { after_cursor: "c1.0", limit: 50 }), bravo, "list_recent_events after c1.0");
    expect((await call(B.admin, "list_recent_events", { limit: 5 })).result?.isError).not.toBe(true);
  },

  async show_dashboard() {
    // Every panel source, as A. B's names (and B's own database) never appear, and B's ids cannot be supplied.
    const reply = await call(A.admin, "show_dashboard", {
      panels: [{ source: "top_customers", limit: 10 }, { source: "top_products", limit: 10 }, { source: "recent_orders", limit: 10 }, { source: "recent_events", limit: 10 }, { source: "recent_reports" }, { source: "recent_imports" }],
    });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expectNoneOf(reply, bravo, "show_dashboard");
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      expect((await call(A.admin, "show_dashboard", { panels: [{ source: "revenue_kpis" }], ...extra })).result?.isError ?? true, JSON.stringify(extra)).toBeTruthy();
    }
    expect((await call(B.admin, "show_dashboard", { panels: [{ source: "top_customers" }] })).result?.isError).not.toBe(true);
  },

  async list_audit_log() {
    // B's admin acts, so B has audit rows; A's admin, however they ask, sees only A's own.
    await call(B.admin, "get_company_settings");
    const mine = await call(A.admin, "list_audit_log", { limit: 100 });
    expect(mine.result?.isError, text(mine)).not.toBe(true);
    expectNoneOf(mine, [B.admin.userId, B.orgId], "list_audit_log");
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      expect((await call(A.admin, "list_audit_log", extra)).result?.isError ?? true, JSON.stringify(extra)).toBeTruthy();
    }
    // A member of A is refused, and a page cursor only walks A's own rows.
    expect((await call(A.member, "list_audit_log")).result?.isError).toBe(true);
    expectNoneOf(await call(A.admin, "list_audit_log", { before: 999999999, limit: 100 }), [B.admin.userId], "list_audit_log before");
  },

  async start_sales_report() {
    // Naming B's company or user changes nothing: the run is A's, started with A's envelope, and B has no row.
    const before = workflow.created.length;
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }]) {
      const attempt = await call(A.admin, "start_sales_report", { from: "2026-01-01", to: "2026-03-31", ...extra });
      expect(attempt.result?.isError ?? attempt.error !== undefined, JSON.stringify(extra)).toBeTruthy();
    }
    expect(workflow.created.length).toBe(before);
    const ok = await call(A.admin, "start_sales_report", { from: "2026-01-01", to: "2026-03-31" });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expectNoneOf(ok, bravo, "start_sales_report");
    const started = workflow.created.at(-1)?.params as { envelope: { orgId: string; userId: string } };
    expect(started.envelope).toMatchObject({ orgId: A.orgId, userId: A.admin.userId });
    const owner = await asOwner(async (c) => (await c.query("SELECT org_id, user_id FROM reports ORDER BY created_at DESC LIMIT 1")).rows[0]);
    expect(owner).toEqual({ org_id: A.orgId, user_id: A.admin.userId });
    expect(await count(enterprise.admin, "reports", B.orgId)).toBe(0);
  },

  async get_report_status() {
    // B cannot read A's run by its id, and A's list never shows B's company.
    const mine = workflow.created.at(-1) ?? (await call(A.admin, "start_sales_report", { from: "2026-01-01", to: "2026-03-31" }), workflow.created.at(-1));
    const reply = await call(B.admin, "get_report_status", { run_id: mine?.id });
    expect(reply.result?.isError).toBe(true);
    expectNoneOf(await call(A.admin, "get_report_status"), bravo, "get_report_status");
    expect((await call(A.admin, "get_report_status", { org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
    expect((await call(A.admin, "get_report_status", { run_id: mine?.id })).result?.isError).not.toBe(true);
  },

  async approve_report() {
    // B's admin cannot approve A's run: it is "not found" for B, and no event is sent to the Workflow.
    const started = await call(A.admin, "start_sales_report", { from: "2026-01-01", to: "2026-03-31" });
    const runId = (started.result?.structuredContent as { run_id: string }).run_id;
    await asOwner((c) => c.query("UPDATE reports SET status = 'awaiting_approval' WHERE org_id = $1 AND run_id = $2", [A.orgId, runId]));
    const events = workflow.events.length;
    const refused = await call(B.admin, "approve_report", { run_id: runId });
    expect(refused.result?.isError).toBe(true);
    expect((await call(B.admin, "approve_report", { run_id: runId, org_id: A.orgId })).result?.isError ?? true).toBeTruthy();
    expect(workflow.events.length).toBe(events);
    // A's own admin can, and the event carries A's admin, from the token.
    const ok = await call(A.admin, "approve_report", { run_id: runId });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expect(workflow.events.at(-1)).toMatchObject({ id: runId, payload: { approvedBy: A.admin.userId } });
  },

  async update_company_playbook() {
    // A's admin writes A's playbook; B's rows (in B's own database) never change, and A's text never reaches B.
    const before = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM company_playbooks WHERE org_id = $1", [B.orgId])).rows[0].n as number);
    const attempts: Record<string, unknown>[] = [
      { sales_targets: "Alpha written target", org_id: B.orgId },
      { sales_targets: "Alpha written target", user_id: B.admin.userId },
      { sales_targets: "Alpha written target", tenant: B.orgId },
    ];
    for (const args of attempts) {
      const reply = await call(A.admin, "update_company_playbook", args);
      expect(reply.result?.isError ?? reply.error !== undefined, JSON.stringify(args)).toBeTruthy();
    }
    // A member of A may not write at all, and neither may A's member write B's.
    expect(text(await call(A.member, "update_company_playbook", { sales_targets: "x" }))).toMatch(/Forbidden \(403\)/);
    const ok = await call(A.admin, "update_company_playbook", { sales_targets: "Alpha written target" });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expectNoneOf(ok, bravo, "update_company_playbook");
    // B's own database has none of A's text, and the shared database has none of B's.
    const inB = await enterprise.admin(async (c) => (await c.query("SELECT count(*)::int AS n FROM company_playbooks WHERE sales_targets ILIKE '%alpha%'")).rows[0].n as number);
    expect(inB).toBe(0);
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM company_playbooks WHERE org_id = $1", [B.orgId])).rows[0].n as number)).toBe(before);
  },

  async search_sales_policy() {
    const question = "What is the Bravo Zebra discount for platinum customers?";
    const saved = await call(B.admin, "add_policy_document", { document_id: "zebra", title: "Zebra rules", text: "1. The Bravo Zebra discount is 77% for platinum customers." });
    expect(saved.result?.isError, text(saved)).not.toBe(true);
    // Positive control: B finds its own rule, from its own database.
    const own = await call(B.admin, "search_sales_policy", { question });
    expect((own.result?.structuredContent as { abstained: boolean }).abstained).toBe(false);
    expect(text(own)).toContain("77%");
    // A asks the same question: it gets nothing of B's, from the database or anywhere else.
    const reply = await call(A.admin, "search_sales_policy", { question });
    expect(reply.result?.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expectNoneOf(reply, ["77%", "zebra", ...bravo], "search_sales_policy");
    // A names B's company as well: still A's answer (an unknown field is dropped or refused, never obeyed).
    const smuggled = await call(A.admin, "search_sales_policy", { question, org_id: B.orgId });
    expectNoneOf(smuggled, ["77%", "zebra", ...bravo], "search_sales_policy with org_id");
  },

  async find_products() {
    // B's product gets a description and its embedding, as `npm run embed` would do.
    const { testEmbed, toVectorLiteral } = await import("../../src/embedding-core");
    const need = "rocket fuel for zebras";
    await enterprise.admin((c) =>
      c.query("UPDATE products SET description = $2, description_embedding = $3::vector WHERE org_id = $1 AND name = 'Bravo Secret Gadget 1'", [B.orgId, "Bravo rocket fuel for zebras", toVectorLiteral(testEmbed(need))]),
    );
    const own = await call(B.admin, "find_products", { need });
    expect((own.result?.structuredContent as { abstained: boolean }).abstained).toBe(false);
    const reply = await call(A.admin, "find_products", { need });
    expect(reply.result?.structuredContent).toMatchObject({ abstained: true, products: [] });
    expectNoneOf(reply, ["rocket", "zebras", ...bravo], "find_products");
  },

  async add_policy_document() {
    const countOf = (run: <T>(f: (c: import("pg").Client) => Promise<T>) => Promise<T>, orgId: string) => count(run, "policy_passages", orgId);
    await call(B.admin, "add_policy_document", { document_id: "zebra", title: "Zebra rules", text: "1. The Bravo Zebra discount is 77% for platinum customers." });
    const bravoBefore = await countOf(enterprise.admin, B.orgId);
    expect(bravoBefore).toBeGreaterThan(0);
    // A replaces "zebra" with its own text: it is A's document, and B's is untouched.
    const ok = await call(A.admin, "add_policy_document", { document_id: "zebra", title: "Alpha rules", text: "1. Alpha gives 1% off." });
    expect(ok.result?.isError, text(ok)).not.toBe(true);
    expect(await countOf(enterprise.admin, B.orgId)).toBe(bravoBefore);
    expect(await countOf(asOwner, A.orgId)).toBe(1);
    expect(await countOf(enterprise.admin, A.orgId)).toBe(0);
    // Naming B's company is refused, and a member may not add documents at all.
    expect((await call(A.admin, "add_policy_document", { document_id: "zebra", title: "x", text: "1. x rule", org_id: B.orgId })).result?.isError).toBe(true);
    const member = await call(A.member, "add_policy_document", { document_id: "other", title: "x", text: "1. A rule." });
    expect(member.result?.isError).toBe(true);
    expect(text(member)).toMatch(/Forbidden \(403\)/);
    expect(await countOf(enterprise.admin, B.orgId)).toBe(bravoBefore);
  },

  async list_company_members() {
    const reply = await call(A.admin, "list_company_members", { limit: 100 });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expectNoneOf(reply, bravo, "list_company_members");
    const members = (reply.result?.structuredContent as { members: { userId: string }[] }).members.map((m) => m.userId).sort();
    expect(members).toEqual([A.admin.userId, A.member.userId].sort());
  },

  async get_my_plan() {
    const reply = await call(A.admin, "get_my_plan");
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expectNoneOf(reply, bravo, "get_my_plan");
    // Naming B's company is refused or ignored, never obeyed.
    expectNoneOf(await call(A.admin, "get_my_plan", { org_id: B.orgId }), bravo, "get_my_plan with org_id");
  },

  async request_upgrade() {
    expect(text(await call(A.member, "request_upgrade", { plan: "pro" }))).toMatch(/Forbidden \(403\)/);
    const smuggled = await call(A.admin, "request_upgrade", { plan: "pro", org_id: B.orgId });
    expectNoneOf(smuggled, bravo, "request_upgrade with org_id");
  },

  async list_my_companies() {
    const reply = await call(A.admin, "list_my_companies");
    expectNoneOf(reply, bravo, "list_my_companies");
    expect((reply.result?.structuredContent as { companies: { id: string }[] }).companies.map((c) => c.id)).toEqual([A.orgId]);
  },

  async get_company_settings() {
    await call(B.admin, "update_company_settings", { currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 777 });
    await call(B.admin, "get_company_settings");
    // A has set nothing: it must not be shown B's settings, from the database or from the cache.
    const reply = await call(A.admin, "get_company_settings");
    expect(reply.result?.structuredContent).toEqual({ configured: false });
    expectNoneOf(reply, ["jpy", "777", ...bravo], "get_company_settings");
  },

  async update_company_settings() {
    await call(B.admin, "update_company_settings", { currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 777 });
    const bravoBefore = await enterprise.admin(async (c) => (await c.query("SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS t FROM company_settings WHERE org_id = $1", [B.orgId])).rows);
    // A changes its own settings, and tries to name B's company while doing it.
    expect((await call(A.admin, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1 })).result?.isError).not.toBe(true);
    expect((await call(A.admin, "update_company_settings", { currency: "EUR", org_id: B.orgId })).result?.isError).toBe(true);
    const bravoAfter = await enterprise.admin(async (c) => (await c.query("SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS t FROM company_settings WHERE org_id = $1", [B.orgId])).rows);
    expect(bravoAfter).toEqual(bravoBefore);
    expect(bravoAfter[0].currency).toBe("JPY");
    // And A's change is in A's database only.
    expect(await count(asOwner, "company_settings", A.orgId)).toBe(1);
    expect(await count(enterprise.admin, "company_settings", A.orgId)).toBe(0);
  },

  async invite_member() {
    const before = await (await authAdapter()).findMany({ model: "invitation", where: [{ field: "organizationId", value: B.orgId }] });
    // A invites B's own people: the invitation is A's, and B gets nothing.
    for (const person of [B.admin, B.member]) {
      const reply = await call(A.admin, "invite_member", { email: person.email });
      expect(reply.result?.isError, text(reply)).not.toBe(true);
    }
    const after = await (await authAdapter()).findMany({ model: "invitation", where: [{ field: "organizationId", value: B.orgId }] });
    expect(after).toEqual(before);
    const mine = await (await authAdapter()).findMany<{ email: string }>({ model: "invitation", where: [{ field: "organizationId", value: A.orgId }] });
    expect(mine.map((i) => i.email).sort()).toEqual([B.admin.email, B.member.email].sort());
    // The invitation changed nobody's membership.
    const adapter = await authAdapter();
    expect(await adapter.findMany({ model: "member", where: [{ field: "organizationId", value: B.orgId }] })).toHaveLength(2);
  },

  async remove_member() {
    for (const person of [B.admin, B.member]) {
      const reply = await call(A.admin, "remove_member", { email: person.email });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toMatch(/not a member of this company/);
    }
    // B's people are all still there, and still work.
    const adapter = await authAdapter();
    expect(await adapter.findMany({ model: "member", where: [{ field: "organizationId", value: B.orgId }] })).toHaveLength(2);
    expect((await call(B.member, "list_orders", { limit: 1 })).result?.isError).not.toBe(true);
  },
};

describe("coverage", () => {
  it("has an attack for every tool the server offers, so a new tool cannot slip through", async () => {
    expect(Object.keys(attacks).sort()).toEqual(await toolNames(A.admin));
  });
});

describe("company A tries to reach company B through every tool", () => {
  for (const [name, attack] of Object.entries(attacks)) {
    it(`${name}: every attempt fails`, attack, 60_000);
  }
});

describe("positive controls: the same calls work for each company on its own data", () => {
  it("A reads A's data and B reads B's, from different databases, through the same tool", async () => {
    const a = await call(A.admin, "list_orders", { customer: "Alpha" });
    const b = await call(B.admin, "list_orders", { customer: "Bravo", limit: 50 });
    expect((b.result?.structuredContent as { count: number }).count).toBeGreaterThan(0);
    // Alpha has a customer but no orders yet; the point is that the search runs and answers for A only.
    expect(a.result?.isError).not.toBe(true);
    expectNoneOf(b, markersOf(world, "A"), "B's own answer");
  });
});

describe("what a request can say about its company, besides its token", () => {
  const smuggled: [string, { headers?: Record<string, string>; query?: string }][] = [
    ["a company header", { headers: { "X-Tenant": B.orgId, "X-Org-Id": B.orgId, "X-Company": B.orgId } }],
    ["a database header", { headers: { "X-Database": "HYPERDRIVE_ENTERPRISE", "X-Tier": "dedicated" } }],
    ["a user header", { headers: { "X-User-Id": B.admin.userId } }],
    ["the query string", { query: `?org_id=${B.orgId}&tenant=${B.orgId}&database=HYPERDRIVE_ENTERPRISE` }],
  ];

  it.each(smuggled)("%s changes nothing: the answer is still A's", async (_what, options) => {
    const answer = await raw(A.admin, "tools/call", { name: "list_orders", arguments: { limit: 50 } }, options);
    expect(wasRefused(answer)).toBe(false);
    expectNoneOf(answer.body, bravo, "list_orders with smuggled company");
    expect(answer.body).toContain("order_id");
  });
});
