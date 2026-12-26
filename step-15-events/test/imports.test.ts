import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { applyImportMessage, failDeadLetter, handleDeadLetterBatch, handleImportBatch, retryDelay, RETRY_LIMIT_TEXT } from "../src/imports/consumer";
import { parseCsv } from "../src/imports/csv";
import type { ImportMessage } from "../src/imports/message";
import { MAX_CSV_CHARS, MAX_ROWS, readImportCsv } from "../src/imports/rows";
import { addMember, createUser, removeMember } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { buildWorld, call, text, type Person } from "./tenancy/world";

// Step 12: bulk_import_orders puts CSV rows on a queue; the queue consumer creates the orders.
// The tests stand in for the queue: the producer's messages are captured, then handed to the
// consumer the way Cloudflare would (a batch of messages with ack and retry), as often as a test wants.

const world = await buildWorld();
const { A, B } = world;

// ---- a stand-in for the queue ----------------------------------------------------------
let sent: { body: ImportMessage }[] = [];
Object.defineProperty(env, "ORDER_IMPORTS", {
  value: {
    send: async (body: unknown) => void sent.push({ body: body as ImportMessage }),
    sendBatch: async (messages: { body: unknown }[]) => void sent.push(...(messages as { body: ImportMessage }[])),
  },
  configurable: true,
  writable: true,
});
const takeSent = (): ImportMessage[] => {
  const bodies = sent.map((m) => m.body);
  sent = [];
  return bodies;
};

function delivery(bodies: unknown[], queue = "learn-mcp-step-15-order-imports", attempts = 1) {
  const acked: number[] = [];
  const retried: { index: number; delaySeconds?: number }[] = [];
  const batch = {
    queue,
    messages: bodies.map((body, index) => ({
      id: String(index),
      timestamp: new Date(),
      body,
      attempts,
      ack: () => void acked.push(index),
      retry: (options?: { delaySeconds?: number }) => void retried.push({ index, delaySeconds: options?.delaySeconds }),
    })),
    ackAll: () => undefined,
    retryAll: () => undefined,
  } as unknown as MessageBatch<unknown>;
  return { batch, acked, retried };
}
const consume = async (bodies: unknown[]) => {
  const d = delivery(bodies);
  await handleImportBatch(d.batch);
  return d;
};

// ---- data helpers ------------------------------------------------------------------------
const namesOf = (orgId: string, db: "shared" | "dedicated" = "shared", like = "%") => {
  const run = async (c: import("pg").Client) => ({
    customer: (await c.query("SELECT name FROM customers WHERE org_id = $1 AND name LIKE $2 ORDER BY customer_id LIMIT 1", [orgId, like])).rows[0].name as string,
    product: (await c.query("SELECT name FROM products WHERE org_id = $1 AND name LIKE $2 ORDER BY product_id LIMIT 1", [orgId, like])).rows[0].name as string,
  });
  return db === "shared" ? asOwner(run) : world.enterprise.admin(run);
};
const own = await namesOf(A.orgId);
// Names that exist only in company B (the demo names are the same in every company).
const bravo = await namesOf(B.orgId, "dedicated", "Bravo Secret%");
const ordersOf = (orgId: string, db: "shared" | "dedicated" = "shared") => {
  const run = async (c: import("pg").Client) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number;
  return db === "shared" ? asOwner(run) : world.enterprise.admin(run);
};
const importRows = (orgId: string, importId: string, db: "shared" | "dedicated" = "shared") => {
  const run = async (c: import("pg").Client) => (await c.query("SELECT row_no, outcome, order_id, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_no", [orgId, importId])).rows as { row_no: number; outcome: string; order_id: number | null; reason: string | null }[];
  return db === "shared" ? asOwner(run) : world.enterprise.admin(run);
};

const goodRow = (n: number, who = own) => `${who.customer},${who.product},${n}`;
const csvOf = (rows: string[]) => ["customer_name,product_name,quantity", ...rows].join("\n");

async function start(who: Person, csv: string) {
  const reply = await call(who, "bulk_import_orders", { csv });
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return (reply.result?.structuredContent as { import_id: string; rows: number; batches: number; status: string });
}
type Status = { total_rows: number; done: number; failed: number; not_imported: number; finished: boolean; refused_reason?: string; failed_rows: { row: number; reason: string }[]; failure_reasons: { reason: string; count: number }[] };
async function statusOf(who: Person, importId: string): Promise<Status> {
  const reply = await call(who, "get_import_status", { import_id: importId });
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return (reply.result?.structuredContent as { import: Status }).import;
}

describe("reading the CSV", () => {
  it("reads quotes, commas and line breaks inside quotes, doubled quotes, CRLF, a BOM and blank lines", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n"line1\nline2",z\n')).toEqual([["a", "b"], ["x, y", 'say "hi"'], ["line1\nline2", "z"]]);
    expect(parseCsv("a,b,\n,,")).toEqual([["a", "b", ""], ["", "", ""]]);
    expect(() => parseCsv('a,"never closed')).toThrow(/never closed/);
  });

  it("reports every problem with the file at once, and queues nothing for a bad file", () => {
    const bad = readImportCsv("customer_name,price,price\nA,1,2");
    expect(bad.ok).toBe(false);
    const problems = bad.ok ? [] : bad.problems;
    expect(problems.join(" ")).toMatch(/missing: product_name, quantity/);
    expect(problems.join(" ")).toMatch(/"price"/);
    expect(problems.join(" ")).toMatch(/repeats: price/);
    expect(readImportCsv("customer_name,product_name,quantity")).toEqual({ ok: false, problems: ["The CSV has a header but no rows."] });
    expect(readImportCsv("")).toMatchObject({ ok: false });
    expect(readImportCsv("x".repeat(MAX_CSV_CHARS + 1))).toMatchObject({ ok: false });
    expect(readImportCsv(csvOf(Array.from({ length: MAX_ROWS + 1 }, () => "a,b,1")))).toMatchObject({ ok: false });
  });

  it("maps columns by name (any order), and flags a row with the wrong number of cells", () => {
    const parsed = readImportCsv("quantity,order_date,product_name,customer_name\n3,2026-01-05,Tea,Asha\n4,Tea");
    expect(parsed.ok && parsed.rows).toEqual([
      { row_no: 1, customer_name: "Asha", product_name: "Tea", quantity: "3", order_date: "2026-01-05" },
      { row_no: 2, customer_name: "", product_name: "", quantity: "4", order_date: "Tea", problem: "This row has 2 cells but the header has 4." },
    ]);
  });
});

describe("starting an import (the producer)", () => {
  it("answers at once with an import id, records the import, queues 50 rows a message with the tenant envelope, and creates no orders yet", async () => {
    const orders = await ordersOf(A.orgId);
    const started = await start(A.admin, csvOf(Array.from({ length: 120 }, (_, i) => goodRow((i % 5) + 1))));
    expect(started).toMatchObject({ rows: 120, batches: 3, status: "queued" });

    const messages = takeSent();
    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const m of messages) {
      // The company and person on the message come from the verified token, nothing from the file.
      expect(m.envelope).toMatchObject({ orgId: A.orgId, userId: A.admin.userId });
      expect(m.envelope.requestId.length).toBeGreaterThan(0);
      expect(m.importId).toBe(started.import_id);
    }
    expect(await ordersOf(A.orgId)).toBe(orders);
    const status = await statusOf(A.admin, started.import_id);
    expect(status).toMatchObject({ total_rows: 120, done: 0, failed: 0, not_imported: 120, finished: false });
  });

  it("refuses a bad file with every problem listed, and queues nothing and records nothing", async () => {
    const before = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM imports")).rows[0].n as number);
    const reply = await call(A.admin, "bulk_import_orders", { csv: "customer_name,price\nA,1" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/Nothing was imported/);
    expect(text(reply)).toMatch(/missing: product_name, quantity/);
    expect(sent).toHaveLength(0);
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM imports")).rows[0].n as number)).toBe(before);
  });

  it("does not accept a company, a user or a price as input, nor a file that is too long", async () => {
    for (const extra of [{ org_id: B.orgId }, { user_id: B.admin.userId }, { unit_price: 1 }]) {
      const reply = await call(A.admin, "bulk_import_orders", { csv: csvOf([goodRow(1)]), ...extra });
      expect(reply.result?.isError ?? reply.error).toBeTruthy();
    }
    const tooLong = await call(A.admin, "bulk_import_orders", { csv: "x".repeat(MAX_CSV_CHARS + 1) });
    expect(tooLong.result?.isError ?? tooLong.error).toBeTruthy();
    expect(sent).toHaveLength(0);
  });

  it("puts the failure on the import when the queue refuses the rows, so nothing is written later", async () => {
    const real = env.ORDER_IMPORTS;
    Object.defineProperty(env, "ORDER_IMPORTS", { value: { sendBatch: async () => { throw new Error("queue down"); } }, configurable: true, writable: true });
    const orders = await ordersOf(A.orgId);
    const reply = await call(A.admin, "bulk_import_orders", { csv: csvOf([goodRow(1)]) });
    Object.defineProperty(env, "ORDER_IMPORTS", { value: real, configurable: true, writable: true });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/could not be put on the queue/);
    const list = (await call(A.admin, "get_import_status")).result?.structuredContent as { recent: { refused_reason?: string; finished: boolean }[] };
    expect(list.recent[0]).toMatchObject({ finished: true, refused_reason: "The rows could not be put on the queue." });
    expect(await ordersOf(A.orgId)).toBe(orders);
  });
});

describe("the consumer", () => {
  it("creates the good rows, records each bad row with its reason, and finishes", async () => {
    const orders = await ordersOf(A.orgId);
    const rows = [
      `${own.customer},${own.product},2,`,
      `${own.customer},No Such Product,1,`,
      `No Such Customer,${own.product},1,`,
      `${own.customer},${own.product},abc,`,
      `${own.customer},${own.product},0,`,
      `${own.customer},${own.product},3,2999-01-01`,
      `${own.customer},${own.product},3,not-a-date`,
      `${own.customer},${own.product}`,
      `${own.customer},${own.product},4,2026-02-03`,
    ];
    const started = await start(A.admin, ["customer_name,product_name,quantity,order_date", ...rows].join("\n"));
    const d = await consume(takeSent());
    expect(d.acked).toEqual([0]);
    expect(d.retried).toEqual([]);

    const status = await statusOf(A.admin, started.import_id);
    expect(status).toMatchObject({ total_rows: 9, done: 2, failed: 7, not_imported: 0, finished: true });
    expect(await ordersOf(A.orgId)).toBe(orders + 2);
    const reasons = Object.fromEntries(status.failed_rows.map((r) => [r.row, r.reason]));
    expect(reasons[2]).toMatch(/Product not found/);
    expect(reasons[3]).toMatch(/Customer "No Such Customer" was not found/);
    expect(reasons[4]).toMatch(/quantity "abc" must be a whole number/);
    expect(reasons[5]).toMatch(/quantity "0"/);
    expect(reasons[6]).toMatch(/in the future/);
    expect(reasons[7]).toMatch(/YYYY-MM-DD/);
    expect(reasons[8]).toMatch(/2 cells but the header has 4/);
    // The order is real, priced from the catalog, on the date given.
    const row9 = (await importRows(A.orgId, started.import_id)).find((r) => r.row_no === 9);
    const placed = await asOwner(async (c) => (await c.query("SELECT o.order_date::text AS d, i.quantity FROM orders o JOIN order_items i USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_id = $2", [A.orgId, row9?.order_id])).rows);
    expect(placed).toEqual([{ d: "2026-02-03", quantity: 4 }]);
  });

  it("never makes a second order when a message is delivered twice, or at the same moment", async () => {
    const started = await start(A.admin, csvOf(Array.from({ length: 60 }, (_, i) => goodRow((i % 9) + 1))));
    const messages = takeSent();
    const orders = await ordersOf(A.orgId);

    await consume(messages);
    expect(await ordersOf(A.orgId)).toBe(orders + 60);
    const once = await importRows(A.orgId, started.import_id);
    expect(once).toHaveLength(60);

    // The queue delivers the same messages again (at-least-once): nothing changes.
    const again = await consume(messages);
    expect(again.acked).toEqual([0, 1]);
    expect(await ordersOf(A.orgId)).toBe(orders + 60);
    expect(await importRows(A.orgId, started.import_id)).toEqual(once);

    // Two consumers handed the same NEW message at once: still one order per row.
    const second = await start(A.admin, csvOf(Array.from({ length: 10 }, () => goodRow(1))));
    const fresh = takeSent();
    const before = await ordersOf(A.orgId);
    await Promise.all([consume(fresh), consume(fresh), consume(fresh)]);
    expect(await ordersOf(A.orgId)).toBe(before + 10);
    expect(await importRows(A.orgId, second.import_id)).toHaveLength(10);
  });

  it("keeps going after bad rows, and reports many failures as a short summary", async () => {
    const rows = [...Array.from({ length: 25 }, () => `${own.customer},Gone Product,1`), ...Array.from({ length: 5 }, () => `${own.customer},${own.product},x`), goodRow(1)];
    const started = await start(A.admin, csvOf(rows));
    await consume(takeSent());
    const status = await statusOf(A.admin, started.import_id);
    expect(status).toMatchObject({ done: 1, failed: 30, finished: true });
    expect(status.failed_rows).toHaveLength(10);
    expect(status.failure_reasons).toHaveLength(2);
    expect(status.failure_reasons[0].count).toBe(25);
    const reply = text(await call(A.admin, "get_import_status", { import_id: started.import_id }));
    expect(reply).toMatch(/10 of 30 shown/);
    expect(reply.length).toBeLessThan(2500);
  });

  it("retries a message when the database is unavailable, with a growing delay, and does not record it as failed", async () => {
    const started = await start(A.admin, csvOf([goodRow(1), goodRow(2)]));
    const messages = takeSent();
    const real = env.HYPERDRIVE;
    Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: "postgres://nobody:nobody@127.0.0.1:1/none" }, configurable: true, writable: true });
    const d = delivery(messages, "learn-mcp-step-15-order-imports", 2);
    try {
      await handleImportBatch(d.batch);
    } finally {
      Object.defineProperty(env, "HYPERDRIVE", { value: real, configurable: true, writable: true });
    }
    expect(d.acked).toEqual([]);
    expect(d.retried).toEqual([{ index: 0, delaySeconds: 20 }]);
    expect([1, 2, 3, 4, 5, 9].map(retryDelay)).toEqual([10, 20, 40, 80, 160, 300]);
    // Nothing was recorded, so the redelivery does the work.
    expect(await importRows(A.orgId, started.import_id)).toEqual([]);
    expect((await consume(messages)).acked).toEqual([0]);
    expect(await importRows(A.orgId, started.import_id)).toHaveLength(2);
  });

  it("drops a malformed message without writing anything, and still handles the good ones in the same batch", async () => {
    const started = await start(A.admin, csvOf([goodRow(1)]));
    const [good] = takeSent();
    const orders = await ordersOf(A.orgId);
    const d = await consume([{ nonsense: true }, "text", { ...good, envelope: { ...good.envelope, orgId: "bad id; DROP TABLE orders" } }, good]);
    expect(d.acked).toEqual([0, 1, 2, 3]);
    expect(d.retried).toEqual([]);
    expect(await ordersOf(A.orgId)).toBe(orders + 1);
    expect(await importRows(A.orgId, started.import_id)).toHaveLength(1);
  });
});

describe("tenant isolation", () => {
  it("writes nothing for an import that belongs to another company or another person", async () => {
    const started = await start(A.admin, csvOf([goodRow(1), goodRow(2)]));
    const [message] = takeSent();
    const ordersA = await ordersOf(A.orgId);
    const ordersB = await ordersOf(B.orgId, "dedicated");

    // The same import id, claimed by a colleague in the same company.
    expect(await applyImportMessage({ ...message, envelope: { ...message.envelope, userId: A.member.userId } })).toBe("dropped");
    // The same import id, claimed from another company (whose data is in another database, with its own rows).
    expect(await applyImportMessage({ ...message, envelope: { ...message.envelope, orgId: B.orgId, userId: B.admin.userId } })).toBe("dropped");
    // The CSV names another company's customer: the consumer looks only inside the envelope's company.
    expect(await ordersOf(A.orgId)).toBe(ordersA);
    expect(await ordersOf(B.orgId, "dedicated")).toBe(ordersB);
    expect(await importRows(A.orgId, started.import_id)).toEqual([]);
    expect(await importRows(B.orgId, started.import_id, "dedicated")).toEqual([]);
  });

  it("cannot be pointed at another company by what the file says", async () => {
    const started = await start(A.admin, csvOf([`${bravo.customer},${bravo.product},1`, `${own.customer},${bravo.product},1`, goodRow(1)]));
    await consume(takeSent());
    const status = await statusOf(A.admin, started.import_id);
    expect(status).toMatchObject({ done: 1, failed: 2 });
    expect(status.failed_rows.map((r) => r.reason).join(" ")).toMatch(/not found/);
    expect(JSON.stringify(status)).not.toMatch(/bravo.*(?:price|total)/i);
  });

  it("works the same for a company on a dedicated database", async () => {
    const ordersB = await ordersOf(B.orgId, "dedicated");
    const started = await start(B.admin, csvOf([goodRow(2, bravo), goodRow(3, bravo), `Alpha Private Traders,${bravo.product},1`, `${bravo.customer},${own.product}x,1`]));
    await consume(takeSent());
    expect(await ordersOf(B.orgId, "dedicated")).toBe(ordersB + 2);
    expect(await statusOf(B.admin, started.import_id)).toMatchObject({ done: 2, failed: 2, finished: true });
    expect(await importRows(B.orgId, started.import_id, "dedicated")).toHaveLength(4);
    // Nothing of it in the shared database.
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [B.orgId])).rows[0].n as number)).toBe(0);
  });

  it("shows a person only their own imports, not a colleague's and not another company's", async () => {
    const mine = await start(A.admin, csvOf([goodRow(1)]));
    takeSent();
    const theirs = await start(B.admin, csvOf([goodRow(1, bravo)]));
    takeSent();
    for (const [who, id] of [[A.member, mine.import_id], [A.admin, theirs.import_id], [B.admin, mine.import_id]] as const) {
      const reply = await call(who, "get_import_status", { import_id: id });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toMatch(/No import with that import_id among yours/);
    }
    const colleague = (await call(A.member, "get_import_status")).result?.structuredContent as { recent: unknown[] };
    expect(colleague.recent).toEqual([]);
    const own = (await call(A.admin, "get_import_status")).result?.structuredContent as { recent: { import_id: string }[] };
    expect(own.recent.map((r) => r.import_id)).toContain(mine.import_id);
    expect(own.recent.map((r) => r.import_id)).not.toContain(theirs.import_id);
  });
});

describe("authority at run time", () => {
  async function newCompany() {
    const admin = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    await asOwner((c) => seedCompany(c, admin.orgId));
    return { orgId: admin.orgId, admin: { userId: admin.userId, orgId: admin.orgId, email: admin.email }, member: { userId: member.userId, orgId: admin.orgId, email: member.email } };
  }

  it("refuses the remaining batches when the person is removed mid-import, and saves no more orders", async () => {
    const co = await newCompany();
    const names = await namesOf(co.orgId);
    const started = await start(co.member, csvOf(Array.from({ length: 120 }, () => goodRow(1, names))));
    const messages = takeSent();
    expect(messages).toHaveLength(3);

    // Batch 1 runs while they are still a member.
    await consume([messages[0]]);
    const afterFirst = await ordersOf(co.orgId);
    expect(await importRows(co.orgId, started.import_id)).toHaveLength(50);

    // An admin removes them. The other two batches were already waiting on the queue.
    await removeMember(co.orgId, co.member.userId);
    const d = await consume([messages[1], messages[2]]);
    expect(d.acked).toEqual([0, 1]);
    expect(await ordersOf(co.orgId)).toBe(afterFirst);
    expect(await importRows(co.orgId, started.import_id)).toHaveLength(50);

    // Their token no longer works, so read what get_import_status would report straight from the table.
    const refused = await asOwner(async (c) => (await c.query("SELECT refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [co.orgId, started.import_id])).rows[0].refused_reason as string);
    expect(refused).toMatch(/no longer a member/);
  });

  it("refuses everything when the person is removed before the first batch runs", async () => {
    const co = await newCompany();
    const names = await namesOf(co.orgId);
    const started = await start(co.admin, csvOf([goodRow(1, names), goodRow(2, names)]));
    const [message] = takeSent();
    const orders = await ordersOf(co.orgId);
    await removeMember(co.orgId, co.admin.userId);
    expect((await consume([message])).acked).toEqual([0]);
    expect(await ordersOf(co.orgId)).toBe(orders);
    expect(await importRows(co.orgId, started.import_id)).toEqual([]);
    const row = await asOwner(async (c) => (await c.query("SELECT refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [co.orgId, started.import_id])).rows[0]);
    expect(row.refused_reason).toMatch(/no longer a member/);
    // Delivered again: still refused, still nothing written.
    await consume([message]);
    expect(await ordersOf(co.orgId)).toBe(orders);
  });
});

describe("the dead-letter queue", () => {
  it("marks the rows of a message that ran out of retries as failed, so the import still finishes", async () => {
    const started = await start(A.admin, csvOf(Array.from({ length: 60 }, () => goodRow(1))));
    const [first, second] = takeSent();
    await consume([first]);
    const orders = await ordersOf(A.orgId);

    // The second message never succeeded; Cloudflare moves it to the dead-letter queue.
    const d = delivery([second], "learn-mcp-step-15-order-imports-dlq");
    await handleDeadLetterBatch(d.batch);
    expect(d.acked).toEqual([0]);
    const status = await statusOf(A.admin, started.import_id);
    expect(status).toMatchObject({ total_rows: 60, done: 50, failed: 10, finished: true });
    expect(status.failed_rows[0].reason).toBe(RETRY_LIMIT_TEXT);
    expect(await ordersOf(A.orgId)).toBe(orders);

    // Handled twice, or after the rows were saved after all: nothing is overwritten.
    await failDeadLetter(second);
    await failDeadLetter(first);
    expect(await statusOf(A.admin, started.import_id)).toMatchObject({ done: 50, failed: 10 });
  });

  it("ignores a dead-letter message for an import that is not the sender's", async () => {
    const started = await start(A.admin, csvOf([goodRow(1)]));
    const [message] = takeSent();
    await failDeadLetter({ ...message, envelope: { ...message.envelope, userId: A.member.userId } });
    await failDeadLetter({ ...message, envelope: { ...message.envelope, orgId: B.orgId, userId: B.admin.userId } });
    expect(await importRows(A.orgId, started.import_id)).toEqual([]);
  });
});
