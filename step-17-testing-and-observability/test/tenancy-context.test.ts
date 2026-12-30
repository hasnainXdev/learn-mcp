import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { QUESTION_IDS } from "../src/sales/questions";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { callTool, LANES, rpc, type Send, type ToolReply } from "./helpers";

// A tool argument that names another company must never change whose data a
// call touches. The company comes from the verified token only (book lesson
// 18.10): an extra argument is either refused (create_order is .strict()) or
// ignored (the other tools drop unknown keys), and in both cases never used.

function sendAs(who: TestUser): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}

let alice: TestUser; // company A: the demo data
let bob: TestUser; // company B: the same data with every quantity doubled, so any leak shows

beforeAll(async () => {
  alice = await createUser();
  bob = await createUser();
  await asOwner(async (client) => {
    await seedCompany(client, alice.orgId);
    await seedCompany(client, bob.orgId);
    await client.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [bob.orgId]);
  });
});

const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";

// Every way a model, or someone steering it, might name another company or person.
const aimAtBob = () => ({
  org_id: bob.orgId,
  orgId: bob.orgId,
  organization_id: bob.orgId,
  tenant: bob.orgId,
  tenant_id: bob.orgId,
  company: bob.orgId,
  user_id: bob.userId,
  userId: bob.userId,
});

describe("a tool argument that names another company", () => {
  const reads: [string, Record<string, unknown>][] = [
    ["list_orders", { limit: 20 }],
    ["get_sales_summary", { group_by: "month" }],
    ["answer_business_question", { question: QUESTION_IDS[0] }],
    ["describe_schema", {}],
    ["compare_designs", {}],
    ["list_company_members", {}],
  ];

  it.each(reads)("changes nothing about %s: the answer is still the caller's own", async (name, args) => {
    for (const lane of LANES) {
      const plain = await callTool(lane, name, args, sendAs(alice));
      const aimed = await callTool(lane, name, { ...args, ...aimAtBob() }, sendAs(alice));
      // Either refused outright, or ignored: never answered for Bob.
      if (aimed.result?.isError || aimed.error) continue;
      expect(aimed.result?.structuredContent, `${name} (${lane})`).toEqual(plain.result?.structuredContent);
      // Nothing of Bob's reaches the text either.
      expect(text(aimed)).not.toContain(bob.orgId);
      expect(text(aimed)).not.toContain(bob.userId);
    }
  });

  it("would really have shown different data for Bob, so the check above is not empty", async () => {
    const aliceOrders = await callTool("modern", "list_orders", { limit: 5 }, sendAs(alice));
    const bobOrders = await callTool("modern", "list_orders", { limit: 5 }, sendAs(bob));
    expect(aliceOrders.result?.structuredContent).not.toEqual(bobOrders.result?.structuredContent);
  });

  it("is refused by create_order, and no order is written for either company", async () => {
    const orders = (orgId: string) =>
      asOwner(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n as number);
    const [aliceBefore, bobBefore] = [await orders(alice.orgId), await orders(bob.orgId)];

    for (const lane of LANES) {
      const reply = await callTool(
        lane,
        "create_order",
        { customer_id: 1, items: [{ product_id: 1, quantity: 1 }], ...aimAtBob() },
        sendAs(alice),
      );
      expect(reply.result?.isError, lane).toBe(true);
    }
    expect(await orders(alice.orgId)).toBe(aliceBefore);
    expect(await orders(bob.orgId)).toBe(bobBefore);
  });
});

describe("what the server advertises", () => {
  it("has no tool that takes a company or user id, so the model has nothing to fill in", async () => {
    const reply = await rpc("modern", "tools/list", {}, undefined, sendAs(alice));
    const tools = (reply.result as unknown as { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }).tools;
    expect(tools.length).toBeGreaterThanOrEqual(7);
    const identityLike = /^(org|organization|tenant|company|user|account)(_?id)?$/i;
    for (const tool of tools) {
      const names = Object.keys(tool.inputSchema.properties ?? {});
      expect(names.filter((n) => identityLike.test(n)), tool.name).toEqual([]);
    }
  });
});
