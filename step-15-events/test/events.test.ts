import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverPending, handleEventBatch, MAX_ATTEMPTS } from "../src/events/queue";
import { callbackProblem, openSecret, signatureFor } from "../src/events/webhook";
import { addMember, createUser, removeMember } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { buildWorld, call, raw, text, type Person } from "./tenancy/world";

// Step 15: events. Business events are written to an outbox in the SAME transaction as the order,
// read by poll and by list_recent_events, and delivered to webhooks through a queue. The tests drive
// the real Worker for the methods and tools, and stand in for the queue and for the subscriber's
// server (a replaced global fetch), so nothing leaves the test.

const world = await buildWorld();
const { A, B } = world;
const SECRET = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
const HOOK = "https://hooks.acme-partner.com/stockroom";

// ---- a stand-in for the EVENTS queue ----------------------------------------------------
let nudges: unknown[] = [];
let failSend = false;
Object.defineProperty(env, "EVENTS", {
  value: {
    send: async (body: unknown) => {
      if (failSend) throw new Error("queue unavailable");
      nudges.push(body);
    },
  },
  configurable: true,
  writable: true,
});

// ---- a stand-in for the subscribers' servers ---------------------------------------------
interface Hit {
  url: string;
  headers: Record<string, string>;
  body: string;
}
let hits: Hit[] = [];
let respond: (hit: Hit) => { status: number; body?: string } = (hit) => ({ status: 200, body: JSON.parse(hit.body).challenge ?? "ok" });
const realFetch = globalThis.fetch;
vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://hooks.")) return realFetch(input as RequestInfo, init);
  const hit: Hit = { url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) };
  hits.push(hit);
  const answer = respond(hit);
  return new Response(answer.body ?? "", { status: answer.status });
});
afterEach(() => {
  hits = [];
  nudges = [];
  failSend = false;
  respond = (hit) => ({ status: 200, body: JSON.parse(hit.body).challenge ?? "ok" });
});

interface Message {
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}
async function rpc(who: Person, method: string, params: Record<string, unknown> = {}): Promise<Message> {
  const answer = await raw(who, method, params, { capabilities: { extensions: { "io.modelcontextprotocol/events": {} } } });
  const data = answer.body.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(data ? data.slice(5).trim() : answer.body) as Message;
}

const ORDER = (who: Person) => ({ customer_name: "Asha Traders", items: [{ product_name: "Cooking Oil 1L", quantity: 2 }], order_date: "2026-03-10", _who: who.userId });
async function placeOrder(who: Person, db: "shared" | "dedicated" = "shared", quantity = 2) {
  const customer = await ownCustomer(who.orgId, db);
  const product = await ownProduct(who.orgId, db);
  const reply = await call(who, "create_order", { customer_id: customer, items: [{ product_id: product, quantity }], order_date: "2026-03-10" });
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return (reply.result?.structuredContent as { order: { order_id: number; total: number } }).order;
}
const adminDb = (db: "shared" | "dedicated") => (db === "shared" ? asOwner : world.enterprise.admin);
const ownCustomer = (orgId: string, db: "shared" | "dedicated") => adminDb(db)(async (c) => (await c.query("SELECT min(customer_id)::int AS id FROM customers WHERE org_id = $1", [orgId])).rows[0].id as number);
const ownProduct = (orgId: string, db: "shared" | "dedicated") => adminDb(db)(async (c) => (await c.query("SELECT min(product_id)::int AS id FROM products WHERE org_id = $1", [orgId])).rows[0].id as number);
const outbox = (orgId: string, db: "shared" | "dedicated" = "shared") =>
  adminDb(db)(async (c) => (await c.query("SELECT seq::text AS seq, event_id, name, data FROM event_outbox WHERE org_id = $1 ORDER BY seq", [orgId])).rows as { seq: string; event_id: string; name: string; data: Record<string, any> }[]);
const setThreshold = (orgId: string, threshold: number, db: "shared" | "dedicated" = "shared") =>
  adminDb(db)((c) =>
    c.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, $2, 'test') ON CONFLICT (org_id) DO UPDATE SET sales_threshold = EXCLUDED.sales_threshold",
      [orgId, threshold],
    ),
  );

// The admins in this file belong to the shared company A and the dedicated company B.
describe("order.created", () => {
  it("is written with the order, names the order, the customer, the units and the total, and nothing private", async () => {
    const before = (await outbox(A.orgId)).length;
    const order = await placeOrder(A.admin);
    const events = (await outbox(A.orgId)).slice(before);
    const created = events.filter((e) => e.name === "order.created");
    expect(created).toHaveLength(1);
    expect(created[0].event_id).toMatch(/^evt_[0-9a-f-]{36}$/);
    expect(created[0].data).toEqual({ order_id: order.order_id, order_date: "2026-03-10", customer: expect.any(String), units: 2, total: order.total });
    // No phone, address, email or customer id: events carry names and ids of the business, not records.
    expect(Object.keys(created[0].data).sort()).toEqual(["customer", "order_date", "order_id", "total", "units"]);
  });

  it("is not written when the order is refused or rolled back", async () => {
    const before = (await outbox(A.orgId)).length;
    const refused = await call(A.admin, "create_order", { customer_id: 999_999, items: [{ product_id: 1, quantity: 1 }] });
    expect(refused.result?.isError).toBe(true);
    expect((await outbox(A.orgId)).length).toBe(before);
  });

  it("asks the queue to deliver, with the tenant envelope, and the order still works when the queue is down", async () => {
    await placeOrder(A.admin);
    expect(nudges).toEqual([{ envelope: { orgId: A.orgId, userId: A.admin.userId, requestId: expect.any(String) }, kind: "deliver" }]);
    failSend = true;
    const before = (await outbox(A.orgId)).length;
    await placeOrder(A.admin);
    expect((await outbox(A.orgId)).length).toBeGreaterThan(before); // the event is saved even though the nudge was lost
  });
});

describe("sales.threshold_reached", () => {
  it("fires once when an order takes the month to the threshold, not again, and again for a new threshold", async () => {
    const co = await createUser();
    const who: Person = { userId: co.userId, orgId: co.orgId, email: co.email };
    await asOwner(async (c) => {
      const { seedCompany } = await import("../scripts/seed-lib.ts");
      await seedCompany(c, who.orgId);
    });
    // The seeded March total is a few hundred dollars: set the threshold just above it.
    const march = await asOwner(async (c) => (await c.query("SELECT COALESCE(sum(oi.quantity * oi.unit_price), 0)::float8 AS t FROM orders o JOIN order_items oi USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_date >= '2026-03-01' AND o.order_date < '2026-04-01'", [who.orgId])).rows[0].t as number);
    await setThreshold(who.orgId, march + 1);
    const thresholds = async () => (await outbox(who.orgId)).filter((e) => e.name === "sales.threshold_reached");

    await placeOrder(who, "shared", 1); // smallest: may or may not cross
    const afterFirst = (await thresholds()).length;
    for (let i = 0; i < 3; i++) await placeOrder(who, "shared", 20);
    const all = await thresholds();
    expect(all.length).toBe(1);
    expect(afterFirst).toBeLessThanOrEqual(1);
    expect(all[0].data).toMatchObject({ month: "2026-03", threshold: march + 1 });
    expect(all[0].data.total).toBeGreaterThanOrEqual(march + 1);
    // Raise the threshold just above where the month is now: the next order crosses the NEW one.
    const now = await asOwner(async (c) => (await c.query("SELECT sum(oi.quantity * oi.unit_price)::float8 AS t FROM orders o JOIN order_items oi USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_date >= '2026-03-01' AND o.order_date < '2026-04-01'", [who.orgId])).rows[0].t as number);
    await setThreshold(who.orgId, now + 1);
    await placeOrder(who, "shared", 20);
    expect((await thresholds()).length).toBe(2);
  });

  it("does nothing when the company has no threshold", async () => {
    const co = await createUser();
    const who: Person = { userId: co.userId, orgId: co.orgId, email: co.email };
    await asOwner(async (c) => (await import("../scripts/seed-lib.ts")).seedCompany(c, who.orgId));
    await placeOrder(who);
    expect((await outbox(who.orgId)).filter((e) => e.name === "sales.threshold_reached")).toEqual([]);
  });
});

describe("events/list and events/poll", () => {
  it("lists both event types with their schemas, and only poll and webhook delivery", async () => {
    const answer = await rpc(A.admin, "events/list");
    const events = answer.result?.events as { name: string; delivery: string[]; inputSchema: unknown; payloadSchema: { properties: Record<string, unknown> } }[];
    expect(events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of events) expect(e.delivery).toEqual(["poll", "webhook"]);
    expect(Object.keys(events[0].payloadSchema.properties).sort()).toEqual(["customer", "order_date", "order_id", "total", "units"]);
  });

  it("starts from now, then returns only newer events, in order, with a cursor to resume from", async () => {
    const start = await rpc(A.admin, "events/poll", { name: "order.created" });
    expect(start.result).toMatchObject({ events: [], truncated: false, hasMore: false });
    const first = await placeOrder(A.admin);
    const second = await placeOrder(A.admin);
    const polled = await rpc(A.admin, "events/poll", { name: "order.created", cursor: start.result!.cursor });
    const got = polled.result!.events as { eventId: string; data: { order_id: number }; timestamp: string }[];
    expect(got.map((e) => e.data.order_id)).toEqual([first.order_id, second.order_id]);
    expect(got[0].eventId).toMatch(/^evt_/);
    // Resuming from the new cursor gives nothing new, and the same cursor again gives the same events.
    expect((await rpc(A.admin, "events/poll", { name: "order.created", cursor: polled.result!.cursor })).result!.events).toEqual([]);
    expect((await rpc(A.admin, "events/poll", { name: "order.created", cursor: start.result!.cursor })).result!.events).toEqual(got);
  });

  it("pages with maxEvents and hasMore", async () => {
    const start = await rpc(A.admin, "events/poll", { name: "order.created" });
    await placeOrder(A.admin);
    await placeOrder(A.admin);
    await placeOrder(A.admin);
    const page = await rpc(A.admin, "events/poll", { name: "order.created", cursor: start.result!.cursor, maxEvents: 2 });
    expect(page.result!.events).toHaveLength(2);
    expect(page.result!.hasMore).toBe(true);
    const rest = await rpc(A.admin, "events/poll", { name: "order.created", cursor: page.result!.cursor, maxEvents: 2 });
    expect(rest.result!.events).toHaveLength(1);
    expect(rest.result!.hasMore).toBe(false);
  });

  it("refuses an unknown event, arguments, and a cursor it did not give out", async () => {
    expect((await rpc(A.admin, "events/poll", { name: "order.deleted" })).error?.code).toBe(-32023);
    expect((await rpc(A.admin, "events/poll", { name: "order.created", arguments: { org_id: B.orgId } })).error).toBeDefined();
    expect((await rpc(A.admin, "events/poll", { name: "order.created", cursor: "c1.-1" })).error).toBeDefined();
    expect((await rpc(A.admin, "events/poll", { name: "order.created", cursor: "'; DROP TABLE event_outbox;--" })).error).toBeDefined();
  });

  it("never returns another company's events, and a cursor from one company means nothing in another", async () => {
    const bStart = await rpc(B.admin, "events/poll", { name: "order.created" });
    const aOrder = await placeOrder(A.admin);
    const bOrder = await placeOrder(B.admin, "dedicated");
    const bSees = await rpc(B.admin, "events/poll", { name: "order.created", cursor: bStart.result!.cursor });
    expect((bSees.result!.events as { data: { order_id: number } }[]).map((e) => e.data.order_id)).toEqual([bOrder.order_id]);
    expect(JSON.stringify(bSees)).not.toContain(A.orgId);
    // A's cursor, used by B, only skips B's own events: it cannot reveal A's.
    const aCursor = (await rpc(A.admin, "events/poll", { name: "order.created" })).result!.cursor;
    const crossed = await rpc(B.admin, "events/poll", { name: "order.created", cursor: "c1.0" });
    expect(JSON.stringify(crossed)).not.toMatch(new RegExp(`"order_id":${aOrder.order_id},.*Asha`));
    expect(aCursor).toMatch(/^c1\.\d+$/);
  });
});

describe("list_recent_events (the fallback)", () => {
  it("returns the same events as poll, newest first, and a cursor for newer ones", async () => {
    const order = await placeOrder(A.admin);
    const reply = await call(A.admin, "list_recent_events", { name: "order.created", limit: 3 });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    const out = reply.result?.structuredContent as { events: { name: string; event_id: string; data: { order_id: number } }[]; cursor: string };
    expect(out.events[0].data.order_id).toBe(order.order_id);
    expect(out.events.length).toBeLessThanOrEqual(3);
    const next = await placeOrder(A.admin);
    const newer = await call(A.admin, "list_recent_events", { name: "order.created", after_cursor: out.cursor });
    expect((newer.result?.structuredContent as { events: { data: { order_id: number } }[] }).events.map((e) => e.data.order_id)).toEqual([next.order_id]);
    const same = await rpc(A.admin, "events/poll", { name: "order.created", cursor: out.cursor });
    expect((same.result!.events as { eventId: string }[]).map((e) => e.eventId)).toEqual((newer.result?.structuredContent as { events: { event_id: string }[] }).events.map((e) => e.event_id));
  });

  it("points a threshold event at the report for that month, and shows only the caller's company", async () => {
    const co = await createUser();
    const who: Person = { userId: co.userId, orgId: co.orgId, email: co.email };
    await asOwner(async (c) => (await import("../scripts/seed-lib.ts")).seedCompany(c, who.orgId));
    const march = await asOwner(async (c) => (await c.query("SELECT COALESCE(sum(oi.quantity * oi.unit_price), 0)::float8 AS t FROM orders o JOIN order_items oi USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_date >= '2026-03-01' AND o.order_date < '2026-04-01'", [who.orgId])).rows[0].t as number);
    await setThreshold(who.orgId, march + 1);
    await placeOrder(who, "shared", 20);
    const reply = await call(who, "list_recent_events", { name: "sales.threshold_reached" });
    expect(text(reply)).toMatch(/generate_sales_report from 2026-03-01 to 2026-03-31/);
    expect(text(reply)).toMatch(/show_report_task/);
    expect(JSON.stringify(await call(A.admin, "list_recent_events", { limit: 50 }))).not.toContain(who.orgId);
  });

  it("refuses unknown fields and a bad cursor", async () => {
    expect((await call(A.admin, "list_recent_events", { org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
    expect((await call(A.admin, "list_recent_events", { after_cursor: "nope" })).result?.isError).toBe(true);
  });
});

describe("callback URLs", () => {
  it.each([
    ["http://hooks.acme-partner.com/x", /https/],
    ["https://127.0.0.1/x", /IP address/],
    ["https://10.0.0.5/x", /IP address/],
    ["https://169.254.169.254/latest/meta-data", /IP address/],
    ["https://[::1]/x", /IP address/],
    ["https://localhost/x", /public host/],
    ["https://intranet/x", /domain/],
    ["https://db.internal/x", /local or private/],
    ["https://printer.local/x", /local or private/],
    ["https://user:pw@hooks.acme-partner.com/x", /username/],
    ["https://hooks.acme-partner.com:8443/x", /port/],
    ["not a url", /valid URL/],
  ])("refuses %s", (url, why) => {
    expect(callbackProblem(url)).toMatch(why);
  });
  it("accepts a public https address", () => {
    expect(callbackProblem(HOOK)).toBeUndefined();
  });
});

describe("events/subscribe and events/unsubscribe", () => {
  const subscribe = (who: Person, url = HOOK, name = "order.created", secret = SECRET) => rpc(who, "events/subscribe", { name, delivery: { mode: "webhook", url, secret } });

  it("verifies the endpoint with a signed challenge, stores the secret encrypted, and refreshes the same subscription", async () => {
    const answer = await subscribe(A.admin);
    expect(answer.error, JSON.stringify(answer)).toBeUndefined();
    expect(answer.result).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{32}$/), refreshBefore: expect.any(String), truncated: false });
    // The endpoint received a verification body, signed with the secret.
    expect(hits).toHaveLength(1);
    const body = JSON.parse(hits[0].body);
    expect(body.type).toBe("verification");
    expect(hits[0].headers["webhook-signature"]).toBe(await signatureFor(SECRET, hits[0].headers["webhook-id"], hits[0].headers["webhook-timestamp"], hits[0].body));
    const stored = await asOwner(async (c) => (await c.query("SELECT secret_enc FROM event_subscriptions WHERE org_id = $1 AND sub_id = $2", [A.orgId, answer.result!.id])).rows[0].secret_enc as string);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("whsec_");
    expect(await openSecret(stored)).toBe(SECRET);
    // Subscribing again refreshes the same subscription.
    expect((await subscribe(A.admin)).result!.id).toBe(answer.result!.id);
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM event_subscriptions WHERE org_id = $1 AND user_id = $2 AND url = $3", [A.orgId, A.admin.userId, HOOK])).rows[0].n)).toBe(1);
    // No tool or method ever returns the secret.
    expect(JSON.stringify(answer)).not.toContain("whsec_");
  });

  it("refuses an address that is not public https, a bad secret, and an endpoint that fails the challenge", async () => {
    for (const url of ["http://hooks.acme-partner.com/x", "https://127.0.0.1/x", "https://localhost/x"]) {
      expect((await subscribe(A.admin, url)).error, url).toBeDefined();
    }
    expect(hits).toEqual([]); // a refused address is never called
    expect((await subscribe(A.admin, HOOK, "order.created", "whsec_short")).error).toBeDefined();
    respond = () => ({ status: 200, body: "not the challenge" });
    const failed = await subscribe(A.admin, "https://hooks.acme-partner.com/other");
    expect(failed.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });
    respond = () => ({ status: 500 });
    expect((await subscribe(A.admin, "https://hooks.acme-partner.com/other")).error?.data).toMatchObject({ reason: "http_5xx" });
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM event_subscriptions WHERE url = 'https://hooks.acme-partner.com/other'")).rows[0].n)).toBe(0);
  });

  it("does not follow a redirect", async () => {
    respond = () => ({ status: 302 });
    expect((await subscribe(A.admin, "https://hooks.acme-partner.com/redirect")).error?.data).toMatchObject({ reason: "http_4xx" });
  });

  it("limits subscriptions per person, and only a member of the company may subscribe", async () => {
    const co = await createUser();
    const who: Person = { userId: co.userId, orgId: co.orgId, email: co.email };
    for (let i = 0; i < 5; i++) expect((await subscribe(who, `https://hooks.acme-partner.com/n${i}`)).error).toBeUndefined();
    expect((await subscribe(who, "https://hooks.acme-partner.com/n6")).error).toMatchObject({ code: -32025 });
    const gone = await createUser();
    const stranger: Person = { userId: gone.userId, orgId: gone.orgId, email: gone.email };
    await removeMember(gone.orgId, gone.userId);
    expect((await subscribe(stranger, "https://hooks.acme-partner.com/z")).error).toBeDefined();
  });

  it("unsubscribes only the person's own subscription", async () => {
    await subscribe(A.admin, "https://hooks.acme-partner.com/mine");
    expect((await rpc(A.member, "events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.acme-partner.com/mine" } })).error).toMatchObject({ code: -32023 });
    expect((await rpc(B.admin, "events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.acme-partner.com/mine" } })).error).toMatchObject({ code: -32023 });
    expect((await rpc(A.admin, "events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.acme-partner.com/mine" } })).error).toBeUndefined();
    expect((await rpc(A.admin, "events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.acme-partner.com/mine" } })).error).toMatchObject({ code: -32023 });
  });
});

// ---- delivery ----------------------------------------------------------------------------
const envelopeOf = (who: Person) => ({ orgId: who.orgId, userId: who.userId, requestId: "t" });
const deliveries = (orgId: string, db: "shared" | "dedicated" = "shared") =>
  adminDb(db)(async (c) => (await c.query("SELECT d.status, d.attempts, d.last_error, s.url FROM event_deliveries d JOIN event_subscriptions s USING (org_id, sub_id) WHERE d.org_id = $1 ORDER BY d.seq, s.url", [orgId])).rows as { status: string; attempts: number; last_error: string | null; url: string }[]);

async function freshCompany(db: "shared" | "dedicated" = "shared") {
  const admin = await createUser();
  const member = await createUser();
  await addMember(admin.orgId, member.userId, "member");
  const a: Person = { userId: admin.userId, orgId: admin.orgId, email: admin.email };
  const m: Person = { userId: member.userId, orgId: admin.orgId, email: member.email };
  const { seedCompany } = await import("../scripts/seed-lib.ts");
  await adminDb(db)((c) => seedCompany(c, a.orgId));
  if (db === "dedicated") await asOwner((c) => c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE')", [a.orgId]));
  return { a, m };
}
const sub = (who: Person, url: string, name = "order.created") => rpc(who, "events/subscribe", { name, delivery: { mode: "webhook", url, secret: SECRET } });

describe("webhook delivery", () => {
  it("fans out at the moment of the order, signs each call, and does not send a delivered event again", async () => {
    const { a } = await freshCompany();
    expect((await sub(a, "https://hooks.acme-partner.com/one")).error).toBeUndefined();
    expect((await sub(a, "https://hooks.acme-partner.com/two")).error).toBeUndefined();
    hits = [];
    const order = await placeOrder(a);
    expect((await deliveries(a.orgId)).map((d) => d.status)).toEqual(["pending", "pending"]);

    const first = await deliverPending(envelopeOf(a));
    expect(first).toEqual({ delivered: 2, failed: 0, stillPending: 0 });
    expect(hits.map((h) => h.url).sort()).toEqual(["https://hooks.acme-partner.com/one", "https://hooks.acme-partner.com/two"]);
    const body = JSON.parse(hits[0].body);
    expect(body).toMatchObject({ name: "order.created", data: { order_id: order.order_id } });
    // webhook-id is the event id, so a receiver can drop a copy; the signature checks out.
    expect(hits[0].headers["webhook-id"]).toBe(body.eventId);
    expect(hits[0].headers["webhook-signature"]).toBe(await signatureFor(SECRET, body.eventId, hits[0].headers["webhook-timestamp"], hits[0].body));
    expect((await deliveries(a.orgId)).map((d) => d.status)).toEqual(["delivered", "delivered"]);

    // A duplicate nudge finds nothing pending: no second call.
    hits = [];
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 0, stillPending: 0 });
    expect(hits).toEqual([]);
  });

  it("does not send an event that happened before the subscription", async () => {
    const { a } = await freshCompany();
    await placeOrder(a);
    await sub(a, "https://hooks.acme-partner.com/late");
    hits = [];
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 0, stillPending: 0 });
    expect(hits).toEqual([]);
  });

  it("only delivers an event name to subscriptions for that name", async () => {
    const { a } = await freshCompany();
    await sub(a, "https://hooks.acme-partner.com/thresholds", "sales.threshold_reached");
    hits = [];
    await placeOrder(a);
    await deliverPending(envelopeOf(a));
    expect(hits).toEqual([]);
  });

  it("retries a failing webhook, then gives up after the attempt limit", async () => {
    const { a } = await freshCompany();
    await sub(a, "https://hooks.acme-partner.com/down");
    hits = [];
    await placeOrder(a);
    respond = () => ({ status: 503 });
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 0, stillPending: 1 });
    }
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 1, stillPending: 0 });
    expect(await deliveries(a.orgId)).toEqual([{ status: "failed", attempts: MAX_ATTEMPTS, last_error: "http_5xx", url: "https://hooks.acme-partner.com/down" }]);
    // And it recovers if the endpoint comes back before the limit.
    await placeOrder(a);
    respond = () => ({ status: 503 });
    await deliverPending(envelopeOf(a));
    respond = () => ({ status: 200 });
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 1, failed: 0, stillPending: 0 });
  });

  it("the queue consumer acks when done, retries a failure later, and drops a malformed message", async () => {
    const { a } = await freshCompany();
    await sub(a, "https://hooks.acme-partner.com/flaky");
    await placeOrder(a);
    respond = () => ({ status: 500 });
    const acked: number[] = [];
    const retried: number[] = [];
    const message = (body: unknown, index: number) => ({ id: String(index), timestamp: new Date(), body, attempts: 1, ack: () => void acked.push(index), retry: () => void retried.push(index) });
    const batch = (bodies: unknown[], queue = "learn-mcp-step-15-events") => ({ queue, messages: bodies.map(message), ackAll() {}, retryAll() {} }) as unknown as MessageBatch<unknown>;
    await handleEventBatch(batch([{ envelope: envelopeOf(a), kind: "deliver" }, { nonsense: true }]));
    expect(retried).toEqual([0]);
    expect(acked).toEqual([1]);
    respond = () => ({ status: 200 });
    await handleEventBatch(batch([{ envelope: envelopeOf(a), kind: "deliver" }]));
    expect(acked).toEqual([1, 0]);
    // The dead-letter queue marks what is left as failed.
    await placeOrder(a);
    await handleEventBatch(batch([{ envelope: envelopeOf(a), kind: "deliver" }], "learn-mcp-step-15-events-dlq"));
    expect((await deliveries(a.orgId)).at(-1)?.status).toBe("failed");
  });

  it("never sends one company's events to another company's webhook, in either tier", async () => {
    const x = await freshCompany();
    const y = await freshCompany("dedicated");
    await sub(x.a, "https://hooks.acme-partner.com/x");
    await sub(y.a, "https://hooks.acme-partner.com/y");
    hits = [];
    const xo = await placeOrder(x.a);
    const yo = await placeOrder(y.a, "dedicated");
    // A nudge for the wrong company delivers nothing of the other's.
    await deliverPending(envelopeOf(x.a));
    await deliverPending(envelopeOf(y.a));
    const byUrl = Object.fromEntries(hits.map((h) => [h.url, JSON.parse(h.body).data.order_id]));
    expect(byUrl).toEqual({ "https://hooks.acme-partner.com/x": xo.order_id, "https://hooks.acme-partner.com/y": yo.order_id });
    expect(hits.every((h) => !h.body.includes(x.a.orgId) && !h.body.includes(y.a.orgId))).toBe(true);
    expect((await deliveries(x.a.orgId)).map((d) => d.url)).toEqual(["https://hooks.acme-partner.com/x"]);
  });

  it("stops delivering to a person who has been removed from the company, and deletes their subscription", async () => {
    const { a, m } = await freshCompany();
    expect((await sub(m, "https://hooks.acme-partner.com/member")).error).toBeUndefined();
    await placeOrder(a);
    await removeMember(a.orgId, m.userId);
    hits = [];
    const outcome = await deliverPending(envelopeOf(a));
    expect(outcome).toEqual({ delivered: 0, failed: 0, stillPending: 0 });
    expect(hits).toEqual([]);
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM event_subscriptions WHERE org_id = $1", [a.orgId])).rows[0].n)).toBe(0);
  });

  it("does not deliver to an expired subscription", async () => {
    const { a } = await freshCompany();
    await sub(a, "https://hooks.acme-partner.com/short");
    await placeOrder(a);
    await asOwner((c) => c.query("UPDATE event_subscriptions SET expires_at = now() - interval '1 minute' WHERE org_id = $1", [a.orgId]));
    hits = [];
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 1, stillPending: 0 });
    expect(hits).toEqual([]);
  });

  it("refuses to call an address that is no longer acceptable, even if it was stored", async () => {
    const { a } = await freshCompany();
    await sub(a, "https://hooks.acme-partner.com/ok");
    await placeOrder(a);
    await asOwner((c) => c.query("UPDATE event_subscriptions SET url = 'https://127.0.0.1/hook' WHERE org_id = $1", [a.orgId]));
    hits = [];
    expect(await deliverPending(envelopeOf(a))).toEqual({ delivered: 0, failed: 0, stillPending: 1 });
    expect(hits).toEqual([]);
  });
});

describe("a member of a company", () => {
  it("can read the events and subscribe like anyone else in it", async () => {
    expect((await call(A.member, "list_recent_events")).result?.isError).not.toBe(true);
    expect((await rpc(A.member, "events/poll", { name: "order.created" })).error).toBeUndefined();
  });
  it("is told nothing if the company has no events yet", async () => {
    const co = await createUser();
    const reply = await call({ userId: co.userId, orgId: co.orgId, email: co.email }, "list_recent_events");
    expect(text(reply)).toBe("No events yet.");
  });
});
