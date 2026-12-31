import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentMonth, monthResetDate } from "../src/billing/plans";
import { handleImportBatch } from "../src/imports/consumer";
import type { ImportMessage } from "../src/imports/message";
import { runReport, type RunStep } from "../src/reports/run";
import { companyUsage } from "../src/state/company-usage";
import { accessToken, addMember, createUser } from "./auth-helpers";
import { givePlan } from "./billing-helpers";
import { asConnector, asOwner } from "./db-helpers";
import { callToolRaw } from "./helpers";
import { seedCompany } from "../scripts/seed-lib.ts";
import { buildWorld, call, text, type Person } from "./tenancy/world";
import { installWorkflowStub } from "./workflow-stub";

// Step 20: the billing can't be tricked. Stripe is replaced by a stand-in for fetch;
// everything else (the webhook route, signatures, RLS, the Durable Object) is real.

const world = await buildWorld();
const { A, B } = world; // A is in the shared database, B has a dedicated one.
installWorkflowStub();

let sent: { body: ImportMessage }[] = [];
Object.defineProperty(env, "ORDER_IMPORTS", {
  value: {
    send: async (body: unknown) => void sent.push({ body: body as ImportMessage }),
    sendBatch: async (messages: { body: unknown }[]) => void sent.push(...(messages as { body: ImportMessage }[])),
  },
  configurable: true,
  writable: true,
});

// ---- a stand-in for Stripe ---------------------------------------------------------------
let sessions: string[] = [];
let cancelled: string[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  sessions = [];
  cancelled = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://api.stripe.com/")) return realFetch(input, init);
    if (init?.method === "DELETE") {
      cancelled.push(url.split("/").pop()!);
      return Response.json({});
    }
    const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    sessions.push(id);
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
});
afterEach(() => vi.restoreAllMocks());

const nowSeconds = () => Math.floor(Date.now() / 1000);
async function webhook(event: Record<string, unknown>, secret = "whsec_vitest") {
  const payload = JSON.stringify(event);
  const t = nowSeconds();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${payload}`));
  const v1 = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const response = await exports.default.fetch("https://example.com/stripe/webhook", { method: "POST", headers: { "Stripe-Signature": `t=${t},v1=${v1}` }, body: payload });
  return { status: response.status, body: (await response.json()) as { outcome?: string } };
}
const eventId = () => `evt_${crypto.randomUUID().replaceAll("-", "")}`;
const completed = (session: string, subscription: string, created = nowSeconds(), id = eventId(), extra: Record<string, unknown> = {}) => ({
  id,
  type: "checkout.session.completed",
  created,
  data: { object: { id: session, customer: "cus_test", subscription, payment_status: "paid", ...extra } },
});
const deleted = (subscription: string, created = nowSeconds()) => ({ id: eventId(), type: "customer.subscription.deleted", created, data: { object: { id: subscription, status: "canceled" } } });
const newSub = () => `sub_${crypto.randomUUID().replaceAll("-", "")}`;

async function company() {
  const user = await createUser();
  return { userId: user.userId, orgId: user.orgId, email: user.email } satisfies Person;
}
async function checkout(who: Person, plan: "pro" | "team" = "pro") {
  const reply = await call(who, "request_upgrade", { plan });
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return sessions.at(-1)!;
}
const planOf = async (who: Person) => {
  const reply = await call(who, "get_my_plan");
  return reply.result?.structuredContent as { plan: string; status: string; used: number; limit: number };
};

// One request from a client that can open a URL (URL-mode elicitation).
async function urlClient(who: Person, params: Record<string, unknown>) {
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await accessToken(who)}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": String(params.name),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } },
        },
      },
    }),
  });
  const body = await response.text();
  const json = body.startsWith("{") ? body : body.split("\n").filter((l) => l.startsWith("data:")).at(-1)!.slice(5);
  return (JSON.parse(json) as { result: Record<string, any> }).result;
}

describe("upgrading", () => {
  it("refuses a member, and makes no Checkout session", async () => {
    const boss = await company();
    const member = await createUser();
    await addMember(boss.orgId, member.userId, "member");
    const reply = await call({ userId: member.userId, orgId: boss.orgId, email: member.email }, "request_upgrade", { plan: "pro" });
    expect(text(reply)).toMatch(/Forbidden \(403\)/);
    expect(sessions).toEqual([]);
  });

  it("sends a URL-mode elicitation, makes one session, and changes nothing until the webhook", async () => {
    const boss = await company();
    const first = await urlClient(boss, { name: "request_upgrade", arguments: { plan: "pro" } });
    expect(first.resultType).toBe("input_required");
    expect(first.inputRequests.upgrade.params.mode).toBe("url");
    expect(first.inputRequests.upgrade.params.url).toContain(sessions[0]);
    const retry = await urlClient(boss, { name: "request_upgrade", arguments: { plan: "pro" }, requestState: first.requestState, inputResponses: { upgrade: { action: "accept" } } });
    expect(retry.structuredContent.status).toBe("checkout_opened");
    expect(sessions).toHaveLength(1);
    expect((await planOf(boss)).plan).toBe("free");
  });

  it("gives a client without elicitation a plain link", async () => {
    const boss = await company();
    const reply = await call(boss, "request_upgrade", { plan: "team" });
    expect(reply.result?.structuredContent).toMatchObject({ status: "checkout_ready", checkout_url: expect.stringContaining("https://checkout.stripe.com/") });
  });

  it("applies a completed checkout in the shared and in a dedicated database", async () => {
    for (const who of [await company(), B.admin]) {
      const session = await checkout(who);
      expect((await webhook(completed(session, newSub()))).body.outcome).toBe("applied");
      expect(await planOf(who)).toMatchObject({ plan: "pro", status: "active", limit: 2000 });
    }
  });

  it("cancels the subscription that a new one replaces", async () => {
    const boss = await company();
    const old = newSub();
    await webhook(completed(await checkout(boss, "pro"), old, nowSeconds() - 10));
    await webhook(completed(await checkout(boss, "team"), newSub()));
    expect(cancelled).toEqual([old]);
    expect((await planOf(boss)).plan).toBe("team");
  });
});

describe("the webhook", () => {
  it("refuses a bad signature", async () => {
    const boss = await company();
    const session = await checkout(boss);
    expect((await webhook(completed(session, newSub()), "whsec_wrong")).status).toBe(400);
    expect((await planOf(boss)).plan).toBe("free");
  });

  it("changes only the company that made the session, even when the metadata names another", async () => {
    const one = await company();
    const other = await company();
    const session = await checkout(one);
    await webhook(completed(session, newSub(), nowSeconds(), eventId(), { metadata: { org_id: other.orgId }, client_reference_id: other.orgId }));
    expect((await planOf(one)).plan).toBe("pro");
    expect((await planOf(other)).plan).toBe("free");
  });

  it("applies the same event once, even when two copies arrive together", async () => {
    const boss = await company();
    const event = completed(await checkout(boss), newSub());
    const outcomes = await Promise.all([webhook(event), webhook(event)]);
    expect(outcomes.map((o) => o.body.outcome).sort()).toEqual(["applied", "duplicate"]);
  });

  it("does not let an older event undo a newer one", async () => {
    const boss = await company();
    const sub = newSub();
    const session = await checkout(boss);
    await webhook(completed(session, sub, nowSeconds() - 100));
    expect((await webhook(deleted(sub))).body.outcome).toBe("applied");
    expect((await webhook(completed(session, sub, nowSeconds() - 50))).body.outcome).toBe("stale");
    expect(await planStatus(boss.orgId)).toBe("canceled");
  });

  it("asks Stripe to retry a cancellation that arrives before its checkout", async () => {
    const boss = await company();
    const sub = newSub();
    const session = await checkout(boss);
    const cancel = deleted(sub);
    expect((await webhook(cancel)).status).toBe(503);
    await webhook(completed(session, sub, cancel.created - 5));
    expect((await webhook(cancel)).body.outcome).toBe("applied");
    expect(await planStatus(boss.orgId)).toBe("canceled");
  });

  it("answers 200 to an event it has no use for", async () => {
    expect((await webhook({ id: eventId(), type: "invoice.paid", created: nowSeconds(), data: { object: { id: "in_123456" } } })).status).toBe(200);
  });

  it("gives the lookup only to the connector, and only the one row it names", async () => {
    const boss = await company();
    const session = await checkout(boss);
    const found = await asConnector(async (c) => (await c.query("SELECT org_id FROM public.lookup_checkout_company($1)", [session])).rows);
    expect(found).toEqual([{ org_id: boss.orgId }]);
    const direct = await asConnector(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.billing_reference', $1, true)", [session]);
      const rows = (await c.query("SELECT org_id FROM checkout_sessions")).rows;
      await c.query("ROLLBACK");
      return rows;
    });
    expect(direct).toEqual([]);
  });
});

const planStatus = (orgId: string) => asOwner(async (c) => (await c.query("SELECT status FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.status as string);

describe("usage limits", () => {
  it("lets exactly one of twenty calls through when one is left", async () => {
    const boss = await company();
    await companyUsage(boss).consume(currentMonth(), 100, 99);
    const replies = await Promise.all(Array.from({ length: 20 }, () => call(boss, "list_my_companies")));
    expect(replies.filter((r) => r.result?.isError !== true)).toHaveLength(1);
    expect(text(replies.find((r) => r.result?.isError)!)).toMatch(/Payment \(402\).*request_upgrade/);
  });

  it("keeps one company's count away from another's", async () => {
    const full = await company();
    const fresh = await company();
    await companyUsage(full).consume(currentMonth(), 100, 100);
    expect((await call(full, "list_my_companies")).result?.isError).toBe(true);
    expect((await call(fresh, "list_my_companies")).result?.isError).not.toBe(true);
    expect((await planOf(fresh)).used).toBe(1);
  });

  it("on a ChatGPT listing keeps the limit and drops every upgrade offer", async () => {
    const boss = await company();
    Object.defineProperty(env, "CHATGPT_LISTING", { value: "true", configurable: true, writable: true });
    try {
      await companyUsage(boss).consume(currentMonth(), 100, 100);
      const refused = await call(boss, "list_my_companies");
      expect(text(refused)).toMatch(/Payment \(402\)/);
      expect(text(refused)).not.toMatch(/upgrade/i);
      expect((await call(boss, "request_upgrade", { plan: "pro" })).result?.structuredContent).toBeUndefined();
      expect(sessions).toEqual([]);
    } finally {
      Object.defineProperty(env, "CHATGPT_LISTING", { value: "false", configurable: true, writable: true });
    }
  });

  it("sets the reset date to the first of next month, rolling December into January", () => {
    expect(monthResetDate("2026-12")).toBe("2027-01-01");
    expect(monthResetDate("2026-01")).toBe("2026-02-01");
    expect(monthResetDate("2026-07")).toBe("2026-08-01");
    expect(monthResetDate("2027-02")).toBe("2027-03-01");
  });

  it("reports next month's first day as the reset date on get_my_plan and the 402 limit error", async () => {
    const boss = await company();
    const expected = monthResetDate(currentMonth());
    expect(expected).not.toBe(`${currentMonth()}-01`);

    expect((await companyUsage(boss).read(currentMonth(), 100)).resetDate).toBe(expected);
    expect((await companyUsage(boss).consume(currentMonth(), 100)).resetDate).toBe(expected);

    const plan = await call(boss, "get_my_plan");
    expect((plan.result?.structuredContent as { reset_date: string }).reset_date).toBe(expected);
    expect(text(plan)).toContain(`resets on ${expected}`);

    await companyUsage(boss).consume(currentMonth(), 100, 99);
    const refused = await call(boss, "list_my_companies");
    expect(text(refused)).toContain(`The count resets on ${expected}.`);
  });
});

describe("a costly action", () => {
  const year = { from: "2025-01-01", to: "2025-12-31" };

  it("asks first on the Free plan, names the cost, and one confirmation starts one report", async () => {
    const boss = await company();
    const first = await callToolRaw("modern", "start_sales_report", year, async (url, init) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${await accessToken(boss)}`);
      return exports.default.fetch(url, { ...init, headers });
    });
    expect(first.result?.structuredContent).toMatchObject({ confirmation_required: true, summary: expect.stringContaining("12 of this company's 100") });
    const confirmed = { ...year, confirmation_token: first.result!.structuredContent!.confirmation_token };
    expect((await call(boss, "start_sales_report", confirmed)).result?.structuredContent).toMatchObject({ status: "started" });
    expect(text(await call(boss, "start_sales_report", confirmed))).toMatch(/already used/);
  });

  it("does not ask when the report is a small share of the plan", async () => {
    const boss = await company();
    await givePlan(boss.orgId, "pro");
    expect((await call(boss, "start_sales_report", year)).result?.structuredContent).toMatchObject({ status: "started" });
  });
});

describe("a cancellation stops queued work", () => {
  it("refuses a queued import at its run-time check", async () => {
    const boss = await company();
    const names = await asOwner(async (c) => {
      await seedCompany(c, boss.orgId);
      return {
        customer: (await c.query("SELECT name FROM customers WHERE org_id = $1 LIMIT 1", [boss.orgId])).rows[0].name as string,
        product: (await c.query("SELECT name FROM products WHERE org_id = $1 LIMIT 1", [boss.orgId])).rows[0].name as string,
      };
    });
    const orders = () => asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [boss.orgId])).rows[0].n as number);
    const before = await orders();
    sent = [];
    const started = await call(boss, "bulk_import_orders", { csv: `customer_name,product_name,quantity\n${names.customer},${names.product},1` });
    expect(started.result?.isError, text(started)).not.toBe(true);
    await givePlan(boss.orgId, "pro", "canceled");
    await handleImportBatch({
      queue: "learn-mcp-step-20-order-imports",
      messages: sent.map((m, i) => ({ id: String(i), timestamp: new Date(), body: m.body, attempts: 1, ack: () => undefined, retry: () => undefined })),
    } as unknown as MessageBatch<unknown>);
    expect(await orders()).toBe(before);
    const reason = await asOwner(async (c) => (await c.query("SELECT refused_reason FROM imports WHERE org_id = $1", [boss.orgId])).rows[0].refused_reason as string);
    expect(reason).toMatch(/subscription was canceled/);
  });

  it("refuses a queued report before it reads any month", async () => {
    const boss = await company();
    const runId = crypto.randomUUID();
    await asOwner((c) => c.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to) VALUES ($1, $2, $3, '2025-01-01', '2025-03-31')", [boss.orgId, runId, boss.userId]));
    await givePlan(boss.orgId, "pro", "canceled");
    const ran: string[] = [];
    const step = {
      async do(name: string, a: unknown, b?: unknown) {
        ran.push(name);
        return ((b ?? a) as () => Promise<unknown>)();
      },
      async waitForEvent() {
        throw new Error("not reached");
      },
    } as unknown as RunStep;
    const result = await runReport({ envelope: { orgId: boss.orgId, userId: boss.userId, requestId: "test-request" }, runId, from: "2025-01-01", to: "2025-03-31" }, step);
    expect(result).toMatchObject({ status: "refused" });
    expect(ran.filter((n) => n.startsWith("read-"))).toEqual([]);
  });
});
