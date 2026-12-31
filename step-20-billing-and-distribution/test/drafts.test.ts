import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import type { Draft } from "../src/state/draft";
import type { UserState } from "../src/state/user-state";
import { addMember, createUser } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { buildWorld, call, expectNoneOf, text, validIdsOf, type Person } from "./tenancy/world";

// Step 11: a draft order built over several calls and a per-user rate limit, both kept in
// the person's own UserState Durable Object. Company A is on the shared tier and B on a
// dedicated database.

const world = await buildWorld();
const { A, B } = world;
const own = await validIdsOf(A.orgId);

const stubOf = (who: Person) => env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(who)));
const ordersOf = (orgId: string) => asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);
const submissions = () => asOwner(async (c) => (await c.query("SELECT draft_id, order_id FROM draft_submissions WHERE org_id = $1", [A.orgId])).rows as { draft_id: string; order_id: number }[]);
// A new person (the admin of a new company) and a new colleague, so a test starts with a clean counter.
async function freshPeople(): Promise<{ admin: Person; member: Person }> {
  const admin = await createUser();
  const member = await createUser();
  await addMember(admin.orgId, member.userId, "member");
  return {
    admin: { userId: admin.userId, orgId: admin.orgId, email: admin.email },
    member: { userId: member.userId, orgId: admin.orgId, email: member.email },
  };
}
const draftOf = async (who: Person) => (await call(who, "view_draft")).result?.structuredContent as { has_draft: boolean; draft?: Draft };

describe("the draft order", () => {
  it("is built over several calls, merged, shown, and kept per person", async () => {
    const admin = A.admin;
    await call(admin, "clear_draft");
    expect((await draftOf(admin)).has_draft).toBe(false);
    expect(text(await call(admin, "view_draft"))).toMatch(/no draft/i);

    await call(admin, "add_to_draft", { customer_id: own.customer });
    await call(admin, "add_to_draft", { items: [{ product_id: own.product, quantity: 2 }] });
    await call(admin, "add_to_draft", { items: [{ product_id: own.product, quantity: 3 }] });
    const shown = await draftOf(admin);
    expect(shown.draft?.customer_id).toBe(own.customer);
    // The same product twice is one line with the quantities added.
    expect(shown.draft?.items).toEqual([{ product_id: own.product, quantity: 5 }]);

    // A colleague in the same company has a draft of their own: they never see this one.
    expect((await draftOf(A.member)).has_draft).toBe(false);
    // Giving a customer by name replaces the one by id.
    await call(admin, "add_to_draft", { customer_name: "Somebody Else" });
    const renamed = (await draftOf(admin)).draft;
    expect(renamed?.customer_name).toBe("Somebody Else");
    expect(renamed?.customer_id).toBeUndefined();
  });

  it("refuses nothing-to-add, both customers, too many lines, and too many units, and changes nothing", async () => {
    const admin = A.admin;
    await call(admin, "clear_draft");
    await call(admin, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 999 }] });
    const before = (await draftOf(admin)).draft;
    expect((await call(admin, "add_to_draft", {})).result?.isError).toBe(true);
    expect((await call(admin, "add_to_draft", { customer_id: 1, customer_name: "x" })).result?.isError).toBe(true);
    const tooMany = await call(admin, "add_to_draft", { items: [{ product_id: own.product, quantity: 2 }] });
    expect(tooMany.result?.isError).toBe(true);
    expect(text(tooMany)).toMatch(/1000 per line/);
    const lines = Array.from({ length: 21 }, (_, i) => ({ product_id: 1000 + i, quantity: 1 }));
    expect((await call(admin, "add_to_draft", { items: lines })).result?.isError).toBe(true);
    expect((await draftOf(admin)).draft).toEqual(before);
  });

  it("places an order, clears the draft only afterwards, and keeps it when the order is refused", async () => {
    const admin = A.admin;
    await call(admin, "clear_draft");
    expect(text(await call(admin, "submit_draft"))).toMatch(/no draft/i);

    // A product that does not exist: refused, nothing saved, and the draft is kept.
    await call(admin, "add_to_draft", { customer_id: own.customer, items: [{ product_name: "No Such Product", quantity: 1 }] });
    const orders = await ordersOf(A.orgId);
    const refused = await call(admin, "submit_draft");
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toMatch(/is kept/);
    expect(await ordersOf(A.orgId)).toBe(orders);
    expect((await draftOf(admin)).has_draft).toBe(true);

    // Fix it and place it.
    await call(admin, "clear_draft");
    await call(admin, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 4 }] });
    const placed = await call(admin, "submit_draft");
    expect(placed.result?.isError, text(placed)).not.toBe(true);
    const result = placed.result?.structuredContent as { submitted: boolean; order_id: number; already_saved: boolean; total: number };
    expect(result).toMatchObject({ submitted: true, already_saved: false });
    expect(result.total).toBeGreaterThan(0);
    expect(await ordersOf(A.orgId)).toBe(orders + 1);
    expect((await draftOf(admin)).has_draft).toBe(false);
    // It is a real order, in the same table create_order writes.
    const line = await asOwner(async (c) => (await c.query("SELECT quantity FROM order_items WHERE org_id = $1 AND order_id = $2", [A.orgId, result.order_id])).rows);
    expect(line).toEqual([{ quantity: 4 }]);
  });

  it("never saves the same draft twice, even when the draft was not cleared after the order was saved", async () => {
    const admin = A.admin;
    await call(admin, "clear_draft");
    await call(admin, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }] });
    const saved = (await draftOf(admin)).draft!;
    const first = (await call(admin, "submit_draft")).result?.structuredContent as { order_id: number };
    const orders = await ordersOf(A.orgId);

    // The connection dropped after the order was saved and before the draft was cleared: put the draft back.
    await runInDurableObject(stubOf(admin), async (_object: UserState, state) => {
      await state.storage.put("draft", saved);
    });
    expect((await draftOf(admin)).has_draft).toBe(true);
    const retry = await call(admin, "submit_draft");
    expect(retry.result?.isError, text(retry)).not.toBe(true);
    expect(retry.result?.structuredContent).toMatchObject({ order_id: first.order_id, already_saved: true });
    expect(await ordersOf(A.orgId)).toBe(orders);
    expect((await submissions()).filter((s) => s.draft_id === saved.id)).toHaveLength(1);
    expect((await draftOf(admin)).has_draft).toBe(false);

    // An EDITED draft is a new draft: it gets a new order.
    await runInDurableObject(stubOf(admin), async (_object: UserState, state) => {
      await state.storage.put("draft", saved);
    });
    await call(admin, "add_to_draft", { items: [{ product_id: own.product, quantity: 1 }] });
    const edited = await call(admin, "submit_draft");
    expect(edited.result?.structuredContent).toMatchObject({ already_saved: false });
    expect(await ordersOf(A.orgId)).toBe(orders + 1);
  });

  it("keeps an edit made while the order was being saved", async () => {
    const admin = A.admin;
    await call(admin, "clear_draft");
    await call(admin, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }] });
    const old = (await draftOf(admin)).draft!;
    await call(admin, "add_to_draft", { items: [{ product_id: own.product, quantity: 1 }] });
    // finishSubmit for the OLD draft id must not clear the newer one.
    await stubOf(admin).finishSubmit(old.id);
    expect((await draftOf(admin)).has_draft).toBe(true);
  });
});

describe("one object per person, named from the verified company and user", () => {
  it("gives two people in different companies different objects, even with the same user id", () => {
    const sameId = "u-same";
    const a = tenantObjectName({ orgId: A.orgId, userId: sameId });
    const b = tenantObjectName({ orgId: B.orgId, userId: sameId });
    expect(a).toBe(`org:${A.orgId}:user:${sameId}`);
    expect(a).not.toBe(b);
    expect(env.USER_STATE.idFromName(a).toString()).not.toBe(env.USER_STATE.idFromName(b).toString());
  });

  it("keeps A's and B's drafts apart", async () => {
    await call(A.admin, "clear_draft");
    await call(B.admin, "clear_draft");
    await call(B.admin, "add_to_draft", { customer_name: "Bravo Secret Bazaar 1", items: [{ product_name: "Bravo Secret Gadget 1", quantity: 7 }] });
    expect((await draftOf(A.admin)).has_draft).toBe(false);
    expect((await draftOf(B.admin)).draft?.items[0].quantity).toBe(7);
    expectNoneOf(await call(A.admin, "view_draft"), ["bravo"], "view_draft");
  });

  it("takes no object name, user or company as input", async () => {
    for (const tool of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const reply = await call(A.admin, tool, { user_id: B.admin.userId, org_id: B.orgId, draft_id: "x" });
      expect(reply.result?.isError ?? reply.error !== undefined, tool).toBeTruthy();
    }
  });
});

describe("the write limit", () => {
  // The rest of the suite raises the limit so hundreds of calls as a few users pass; these tests
  // remove that override, so the real limit of 20 a minute is what is tested.
  const real = <T>(run: () => Promise<T>) => {
    const raw = env.WRITE_LIMIT_PER_MINUTE;
    delete env.WRITE_LIMIT_PER_MINUTE;
    return run().finally(() => {
      env.WRITE_LIMIT_PER_MINUTE = raw;
    });
  };

  it("lets 20 write calls through in a minute and refuses the 21st with a wait time", async () => {
    await real(async () => {
      const who = (await freshPeople()).admin;
      for (let i = 0; i < 20; i++) {
        const reply = await call(who, "clear_draft");
        expect(reply.result?.isError, `call ${i + 1}: ${text(reply)}`).not.toBe(true);
      }
      const blocked = await call(who, "clear_draft");
      expect(blocked.result?.isError).toBe(true);
      expect(text(blocked)).toMatch(/Rate limit reached.*20 write calls per minute/);
      expect(text(blocked)).toMatch(/wait \d+ seconds/);
      // Every write tool is refused the same way, and no change is made.
      for (const [tool, args] of [["add_to_draft", { customer_id: 1 }], ["create_order", { customer_id: 1, items: [{ product_id: 1, quantity: 1 }] }], ["update_company_settings", { currency: "USD" }], ["update_company_playbook", { sales_targets: "x" }], ["add_policy_document", { document_id: "t", title: "t", text: "1. t" }]] as const) {
        expect(text(await call(who, tool, args)), tool).toMatch(/Rate limit reached/);
      }
      // Reads are not limited.
      expect(text(await call(who, "view_draft"))).not.toMatch(/Rate limit/);
      expect(text(await call(who, "list_my_companies"))).not.toMatch(/Rate limit/);
    });
  });

  it("counts people separately: one person using up the limit does not slow a colleague", async () => {
    await real(async () => {
      const w = await freshPeople();
      for (let i = 0; i < 21; i++) await call(w.admin, "clear_draft");
      expect(text(await call(w.admin, "clear_draft"))).toMatch(/Rate limit reached/);
      expect(text(await call(w.member, "clear_draft"))).not.toMatch(/Rate limit reached/);
      expect(text(await call(B.admin, "clear_draft"))).not.toMatch(/Rate limit reached/);
    });
  });

  it("cannot be passed by simultaneous calls", async () => {
    const stub = stubOf((await freshPeople()).admin);
    const results = await Promise.all(Array.from({ length: 50 }, () => stub.consume(20, 60_000)));
    expect(results.filter((r) => r.ok)).toHaveLength(20);
    const refused = results.filter((r) => !r.ok) as { ok: false; retryAfterSeconds: number }[];
    expect(refused).toHaveLength(30);
    expect(refused[0].retryAfterSeconds).toBeGreaterThan(0);
    expect(refused[0].retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("lets calls through again once the window has passed", async () => {
    const stub = stubOf((await freshPeople()).admin);
    for (let i = 0; i < 3; i++) expect((await stub.consume(3, 150)).ok).toBe(true);
    expect((await stub.consume(3, 150)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect((await stub.consume(3, 150)).ok).toBe(true);
  });
});

describe("clean-up by alarm", () => {
  it("clears a draft untouched for a day, keeps a fresh one, and leaves nothing behind when idle", async () => {
    const who = (await freshPeople()).admin;
    const stub = stubOf(who);
    await call(who, "add_to_draft", { customer_id: own.customer, items: [{ product_id: own.product, quantity: 1 }] });
    const draft = (await draftOf(who)).draft!;
    // The draft says when it will be cleared: a day after it was last changed.
    expect(Date.parse(draft.expires_at) - Date.parse(draft.updated_at)).toBe(24 * 60 * 60 * 1000);

    // A fresh draft survives the alarm.
    await runDurableObjectAlarm(stub);
    expect((await draftOf(who)).has_draft).toBe(true);

    // Pretend it was last touched two days ago: the alarm clears it.
    await runInDurableObject(stub, async (_object: UserState, state) => {
      const old = { ...draft, updated_at: new Date(Date.now() - 48 * 3600_000).toISOString(), expires_at: new Date(Date.now() - 24 * 3600_000).toISOString() };
      await state.storage.put("draft", old);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await draftOf(who)).has_draft).toBe(false);

    // With no draft and no recent writes or reads, nothing is stored and no further alarm is set.
    await runInDurableObject(stub, async (_object: UserState, state) => {
      await state.storage.delete("writes");
      await state.storage.delete("reads");
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.debugKeys()).toEqual([]);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });
});
