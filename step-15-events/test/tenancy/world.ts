import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { seedCompany } from "../../scripts/seed-lib.ts";
import { accessToken, addMember, createUser } from "../auth-helpers";
import { asOwner, dedicatedDatabase } from "../db-helpers";
import { callTool, type Lane, type ToolReply } from "../helpers";

// The cross-tenant suite's two companies, built the same way in every file here
// (each test file has databases of its own, so each builds its own world):
//
//   A  on the SHARED tier. Its rows sit in the shared tables, under row-level security.
//   B  on the DEDICATED tier. Its rows sit in its own database, reached through its own
//      Hyperdrive binding, and the tenants table says so.
//
// Each has an admin and a member. B also has rows that exist only in B (customers,
// products and orders no other company has, all named "Bravo"), so a leak has
// something recognisable to show, and a guessed id means something. A has one
// private customer ("Alpha").
//
// Two neighbours share the databases but nobody signs in as them: one beside A in the
// shared tables, one beside B in the dedicated database. They exist so row-level
// security has other companies' rows to hide from a query that forgot its WHERE.

export const ENTERPRISE = "HYPERDRIVE_ENTERPRISE";

export interface Person {
  userId: string;
  // The company a token for this person speaks for.
  orgId: string;
  email: string;
}

export interface Company {
  orgId: string;
  admin: Person;
  member: Person;
}

export const SHARED_NEIGHBOUR = "tenancy-shared-neighbour";
export const DEDICATED_NEIGHBOUR = "tenancy-dedicated-neighbour";

export async function buildWorld() {
  const enterprise = await dedicatedDatabase(ENTERPRISE);

  async function company(): Promise<Company> {
    const admin = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    return {
      orgId: admin.orgId,
      admin: { userId: admin.userId, orgId: admin.orgId, email: admin.email },
      member: { userId: member.userId, orgId: admin.orgId, email: member.email },
    };
  }
  const A = await company();
  const B = await company();

  // B's own database, plus the row in the SHARED tenants table that routes it there.
  await asOwner((c) =>
    c.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)", [B.orgId, ENTERPRISE]),
  );

  await asOwner(async (c) => {
    await seedCompany(c, A.orgId);
    await seedCompany(c, SHARED_NEIGHBOUR);
    await c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Alpha Private Traders', 'alpha@alpha.example', 'Lahore')", [A.orgId]);
  });
  await enterprise.admin(async (c) => {
    await seedCompany(c, B.orgId);
    await seedCompany(c, DEDICATED_NEIGHBOUR);
    // Everything Bravo-only. Several customers and products, so some ids are higher than any A has.
    await c.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [B.orgId]);
    const category = (await c.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Bravo Secret Category') RETURNING category_id", [B.orgId])).rows[0].category_id as number;
    for (let i = 1; i <= 8; i++) {
      const customer = (
        await c.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Quetta') RETURNING customer_id", [B.orgId, `Bravo Secret Bazaar ${i}`, `bravo${i}@bravo.example`])
      ).rows[0].customer_id as number;
      const product = (
        await c.query("INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 9.99) RETURNING product_id", [B.orgId, category, `Bravo Secret Gadget ${i}`])
      ).rows[0].product_id as number;
      const orderId = 90_000 + i;
      await c.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, '2026-06-15')", [B.orgId, orderId, customer]);
      await c.query("INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 1, $3, 5, 9.99)", [B.orgId, orderId, product]);
    }
  });

  return { A, B, enterprise };
}
export type World = Awaited<ReturnType<typeof buildWorld>>;

// ---------------------------------------------------------------------------
// Acting as a person.

// A real customer and product of company A (ids in the shared tables start after the demo
// company's, so "1" is not A's), so an attempt differs from a valid call in ONE thing only.
export async function validIdsOf(orgId: string): Promise<{ customer: number; product: number }> {
  return asOwner(async (c) => ({
    customer: (await c.query("SELECT min(customer_id)::int AS id FROM customers WHERE org_id = $1", [orgId])).rows[0].id as number,
    product: (await c.query("SELECT min(product_id)::int AS id FROM products WHERE org_id = $1", [orgId])).rows[0].id as number,
  }));
}

export const BRAVO_ORDER_IDS = [90_001, 90_002, 90_003, 90_004, 90_005, 90_006, 90_007, 90_008];

// What identifies a company in any answer: its id, its people, and its private names.
export function markersOf(world: World, which: "A" | "B"): string[] {
  const co = world[which];
  const names = which === "B" ? ["bravo"] : ["alpha private"];
  return [co.orgId, co.admin.userId, co.member.userId, co.admin.email, co.member.email, ...names].map((m) => m.toLowerCase());
}

// Every word of a tool's answer, as one lower-case string, to look for a leak in.
export function wholeReply(reply: ToolReply): string {
  return JSON.stringify(reply).toLowerCase();
}

export function expectNoneOf(reply: ToolReply | string, forbidden: string[], what: string): void {
  const text = typeof reply === "string" ? reply.toLowerCase() : wholeReply(reply);
  for (const marker of forbidden) expect(text.includes(marker), `${what}: the answer contains "${marker}"`).toBe(false);
}

export const text = (reply: ToolReply): string => reply.result?.content?.[0]?.text ?? "";

// One tool call as a person, through the whole Worker.
export function call(who: Person, name: string, args: Record<string, unknown> = {}, lane: Lane = "modern"): Promise<ToolReply> {
  return callTool(lane, name, args, async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  });
}

// A request to /mcp the tests build by hand, for what `callTool` cannot: any method,
// extra headers and query strings, and the real status of the answer.
export async function raw(
  who: Person,
  method: string,
  params: Record<string, unknown> = {},
  options: { lane?: Lane; headers?: Record<string, string>; query?: string; token?: string; capabilities?: Record<string, unknown> } = {},
): Promise<{ status: number; body: string }> {
  const lane = options.lane ?? "modern";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${options.token ?? (await accessToken(who))}`,
    ...options.headers,
  };
  const body: Record<string, unknown> = { ...params };
  if (lane === "modern") {
    headers["MCP-Protocol-Version"] = "2026-07-28";
    headers["Mcp-Method"] = method;
    if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
    if (typeof params.taskId === "string") headers["Mcp-Name"] = params.taskId;
    body._meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": options.capabilities ?? {},
    };
  }
  const response = await exports.default.fetch(`https://example.com/mcp${options.query ?? ""}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: body }),
  });
  return { status: response.status, body: await response.text() };
}

// Why the answer is a refusal: a non-2xx status, or a JSON-RPC error, or a tool error.
export function wasRefused(answer: { status: number; body: string }): boolean {
  if (answer.status >= 400) return true;
  return /"error"\s*:\s*\{/.test(answer.body) || /"isError"\s*:\s*true/.test(answer.body);
}

// The names of every tool the server offers.
export async function toolNames(who: Person): Promise<string[]> {
  const answer = await raw(who, "tools/list");
  const data = answer.body.split("\n").find((line) => line.startsWith("data:"));
  const parsed = JSON.parse(data ? data.slice(5).trim() : answer.body) as { result: { tools: { name: string }[] } };
  return parsed.result.tools.map((t) => t.name).sort();
}
