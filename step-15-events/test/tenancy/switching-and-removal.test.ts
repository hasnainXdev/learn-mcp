import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuthFromEnv } from "../../src/auth";
import { accessToken, addMember, authAdapter, createUser, removeMember, sessionCookie, setRole } from "../auth-helpers";
import { asOwner } from "../db-helpers";
import { buildWorld, call, expectNoneOf, markersOf, raw, text, toolNames, type Person } from "./world";

// Company A's people try to work in company B without belonging to it, and people
// who were removed or demoted try to carry on. Every attempt must fail on the very
// next call, in the shared tier and in the dedicated one.

const world = await buildWorld();
const { A, B } = world;
const bravo = markersOf(world, "B");
const alpha = markersOf(world, "A");

// A person in company `co`, made now (so each test has its own people to remove).
async function newMember(co: { orgId: string }, role: "member" | "admin" = "member"): Promise<Person> {
  const user = await createUser();
  await addMember(co.orgId, user.userId, role);
  return { userId: user.userId, orgId: co.orgId, email: user.email };
}

// Every tool, called with nothing, with this token: a person with no right to the
// company gets turned away before any tool runs, so every call is a 403.
async function everyCallIsRefused(who: Person, token: string, why: string): Promise<void> {
  const names = await toolNames(A.admin);
  const listing = await raw(who, "tools/list", {}, { token });
  expect(listing.status, `${why}: tools/list`).toBe(403);
  for (const name of names) {
    const answer = await raw(who, "tools/call", { name, arguments: {} }, { token });
    expect(answer.status, `${why}: ${name}`).toBe(403);
    expectNoneOf(answer.body, [...bravo, ...alpha], `${why}: ${name}`);
  }
}
const tokenFor = (userId: string, orgId: string) => accessToken({ userId, orgId });

describe("switching to a company the user does not belong to", () => {
  it("a token that names B for A's admin is refused on every call, whatever the tool", async () => {
    await everyCallIsRefused(A.admin, await tokenFor(A.admin.userId, B.orgId), "A's admin with B's company");
  });

  it("the same for A's member, and for a company that does not exist", async () => {
    await everyCallIsRefused(A.member, await tokenFor(A.member.userId, B.orgId), "A's member with B's company");
    await everyCallIsRefused(A.admin, await tokenFor(A.admin.userId, "no-such-company"), "A's admin with a made-up company");
  });

  it("B's people, with B's own token, are served (so the refusals above mean something)", async () => {
    const answer = await call(B.member, "list_orders", { limit: 1 });
    expect(answer.result?.isError, text(answer)).not.toBe(true);
  });

  it("a person who belongs to both companies works in the one their token names, and no other", async () => {
    const both = await createUser();
    await addMember(A.orgId, both.userId, "member");
    await addMember(B.orgId, both.userId, "member");
    const inA = { userId: both.userId, orgId: A.orgId, email: both.email };
    const inB = { userId: both.userId, orgId: B.orgId, email: both.email };

    const listedFromA = await call(inA, "list_my_companies");
    const companies = (listedFromA.result?.structuredContent as { companies: { id: string; current: boolean }[] }).companies;
    // A, B and the person's own company: and only A is the one this connection works in.
    expect(companies.map((c) => c.id)).toEqual(expect.arrayContaining([A.orgId, B.orgId]));
    expect(companies.filter((c) => c.current).map((c) => c.id)).toEqual([A.orgId]);
    expect(companies).toHaveLength(3);
    expect(text(listedFromA)).toMatch(/disconnect and connect this connector again/);

    // The token for A reads A's orders; the token for B reads B's. Neither shows the other's.
    const fromA = await call(inA, "list_orders", { limit: 50 });
    const fromB = await call(inB, "list_orders", { limit: 50 });
    expectNoneOf(fromA, bravo, "both-company user, A's token");
    expectNoneOf(fromB, alpha, "both-company user, B's token");
    // Positive control: the same person, with B's token, finds B's own private customers, and with A's token does not.
    const bravoViaB = await call(inB, "list_orders", { customer: "Bravo", limit: 50 });
    const bravoViaA = await call(inA, "list_orders", { customer: "Bravo", limit: 50 });
    expect((bravoViaB.result?.structuredContent as { count: number }).count).toBeGreaterThan(0);
    expect((bravoViaA.result?.structuredContent as { count: number }).count).toBe(0);
  });

  it("offers no tool that switches company, and no tool takes a company to switch to", async () => {
    const names = await toolNames(A.admin);
    expect(names.filter((n) => /switch|set_active|change_company|select_company|use_company/.test(n))).toEqual([]);
    const reply = await raw(A.admin, "tools/list");
    expect(reply.body).not.toMatch(/"(org_id|organization_id|company_id|tenant_id)"/);
  });

  it("Better Auth itself refuses to make B the active company of A's browser session", async () => {
    const auth = createAuthFromEnv(env);
    const headers = new Headers({ Cookie: await sessionCookie(A.admin.email) });
    await expect(auth.api.setActiveOrganization({ body: { organizationId: B.orgId }, headers })).rejects.toThrow();
    const session = await auth.api.getSession({ headers });
    expect(session?.session.activeOrganizationId).not.toBe(B.orgId);
  });

  it("the sign-in database has none of A's people in B", async () => {
    const members = (await (await authAdapter()).findMany<{ userId: string }>({ model: "member", where: [{ field: "organizationId", value: B.orgId }] })).map((m) => m.userId);
    expect(members).toEqual(expect.arrayContaining([B.admin.userId, B.member.userId]));
    expect(members).not.toContain(A.admin.userId);
    expect(members).not.toContain(A.member.userId);
  });
});

describe.each([
  ["A (shared tier)", () => A],
  ["B (dedicated tier)", () => B],
])("access after removal, company %s", (_label, company) => {
  it("a removed member's very next call is refused, on every tool, and they still work in their own company", async () => {
    const co = company();
    const member = await newMember(co);
    const token = await tokenFor(member.userId, co.orgId);
    expect((await call(member, "list_orders", { limit: 1 })).result?.isError).not.toBe(true);

    const removal = await call(co.admin, "remove_member", { email: member.email });
    expect(removal.result?.isError, text(removal)).not.toBe(true);
    await everyCallIsRefused(member, token, "removed member");

    // Removal is for this company only: the same person's own company still works.
    expect((await call({ ...member, orgId: (await ownCompanyOf(member.userId)) }, "list_my_companies")).result?.isError).not.toBe(true);
  });

  it("a member removed straight from the sign-in database is refused just the same", async () => {
    const co = company();
    const member = await newMember(co);
    const token = await tokenFor(member.userId, co.orgId);
    await removeMember(co.orgId, member.userId);
    await everyCallIsRefused(member, token, "member removed in the database");
  });

  it("a removed admin loses the admin tools and everything else", async () => {
    const co = company();
    const second = await newMember(co, "admin");
    const token = await tokenFor(second.userId, co.orgId);
    expect((await call(second, "list_company_members")).result?.isError).not.toBe(true);
    await call(co.admin, "remove_member", { email: second.email });
    await everyCallIsRefused(second, token, "removed admin");
  });

  it("a demoted admin is refused the admin tools on the very next call, but may still read", async () => {
    const co = company();
    const second = await newMember(co, "admin");
    expect((await call(second, "update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 1 })).result?.isError).not.toBe(true);
    await setRole(co.orgId, second.userId, "member");
    const attempts: [string, Record<string, unknown>][] = [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: co.member.email }],
      ["list_company_members", {}],
    ];
    for (const [name, args] of attempts) {
      const reply = await call(second, name, args);
      expect(reply.result?.isError, name).toBe(true);
      expect(text(reply), name).toMatch(/^Forbidden \(403\)/);
    }
    // Reading is still allowed for a member, and the demotion changed nothing else.
    expect((await call(second, "get_company_settings")).result?.isError).not.toBe(true);
    const rows = await (await authAdapter()).findMany<{ userId: string; role: string }>({ model: "member", where: [{ field: "organizationId", value: co.orgId }] });
    expect(rows.find((r) => r.userId === second.userId)?.role).toBe("member");
    expect(rows.find((r) => r.userId === co.admin.userId)?.role).toBe("admin");
  });

  it("an accepted invitation cannot be used again to rejoin after removal", async () => {
    const co = company();
    const invitee = await createUser();
    const invited = await call(co.admin, "invite_member", { email: invitee.email });
    const link = (invited.result?.structuredContent as { accept_url: string }).accept_url;
    const id = new URL(link).searchParams.get("id") as string;
    const cookie = await sessionCookie(invitee.email);
    const post = () =>
      fetchAccept(id, cookie);
    expect((await post()).status).toBe(200);
    const joined = { userId: invitee.userId, orgId: co.orgId, email: invitee.email };
    expect((await call(joined, "list_orders", { limit: 1 })).result?.isError).not.toBe(true);

    await call(co.admin, "remove_member", { email: invitee.email });
    expect((await post()).status).toBe(403);
    await everyCallIsRefused(joined, await tokenFor(invitee.userId, co.orgId), "removed invitee");
  });
});

describe("removal in one company does not touch the other", () => {
  it("removing someone from A leaves B's people and data exactly as they were", async () => {
    const before = await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number);
    const adapter = await authAdapter();
    const bPeople = async () => (await adapter.findMany<{ userId: string }>({ model: "member", where: [{ field: "organizationId", value: B.orgId }] })).map((m) => m.userId).sort();
    const bBefore = await bPeople();
    const member = await newMember(A);
    await call(A.admin, "remove_member", { email: member.email });
    expect(await asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders")).rows[0].n as number)).toBe(before);
    expect(await bPeople()).toEqual(bBefore);
    expect((await call(B.admin, "list_orders", { limit: 1 })).result?.isError).not.toBe(true);
  });
});

async function ownCompanyOf(userId: string): Promise<string> {
  const rows = await (await authAdapter()).findMany<{ organizationId: string; role: string }>({ model: "member", where: [{ field: "userId", value: userId }] });
  const own = rows.find((r) => r.role.includes("admin"));
  if (!own) throw new Error("The person has no company of their own.");
  return own.organizationId;
}

async function fetchAccept(id: string, cookie: string): Promise<Response> {
  const { exports } = await import("cloudflare:workers");
  return exports.default.fetch(`${env.BETTER_AUTH_URL}/accept-invitation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: env.BETTER_AUTH_URL, Cookie: cookie },
    body: JSON.stringify({ id }),
  });
}
