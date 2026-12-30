import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessToken, addMember, authAdapter, createUser, removeMember, sessionCookie } from "./auth-helpers";
import { callTool, LANES, type Send, type ToolReply } from "./helpers";

// list_my_companies, invite_member, remove_member, and the page where an invited
// person accepts. The tools act through Better Auth's database adapter inside the
// tenant context and check the caller's admin role themselves.

const MCP = "https://example.com/mcp";
const BASE = env.BETTER_AUTH_URL;

function sendAs(who: { userId: string; orgId: string }): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";
const out = <T>(reply: ToolReply) => {
  expect(reply.result?.isError, text(reply)).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};
const call = (who: { userId: string; orgId: string }, name: string, args: Record<string, unknown> = {}) => callTool("modern", name, args, sendAs(who));
const asCompany = (user: { userId: string }, orgId: string) => ({ userId: user.userId, orgId });
const emailOf = () => `${crypto.randomUUID()}@example.com`;

async function memberRows(orgId: string) {
  return (await authAdapter()).findMany<{ userId: string; role: string }>({ model: "member", where: [{ field: "organizationId", value: orgId }] });
}
async function invitationRows(orgId: string) {
  return (await authAdapter()).findMany<{ id: string; email: string; role: string; status: string; expiresAt: Date | string }>({
    model: "invitation",
    where: [{ field: "organizationId", value: orgId }],
  });
}

describe("list_my_companies", () => {
  it("lists the caller's companies with their roles and marks this connection's company", async () => {
    for (const lane of LANES) {
      const admin = await createUser();
      const other = await createUser();
      await addMember(other.orgId, admin.userId, "member");
      const reply = await callTool(lane, "list_my_companies", {}, sendAs(admin));
      const { companies } = out<{ companies: { id: string; name: string; role: string; current: boolean }[] }>(reply);
      expect(companies.map((c) => [c.id, c.role, c.current]).sort()).toEqual(
        [[admin.orgId, "admin", true], [other.orgId, "member", false]].sort(),
      );
      // No tool switches the company: the text says to reconnect.
      expect(text(reply)).toMatch(/disconnect and connect this connector again/);
      expect(text(reply)).toMatch(/No tool can switch companies/);
    }
  });

  it("does not list anyone else's companies, and says nothing about switching when there is one", async () => {
    const solo = await createUser();
    await createUser();
    const reply = await call(solo, "list_my_companies");
    expect(out<{ companies: unknown[] }>(reply).companies).toHaveLength(1);
    expect(text(reply)).not.toMatch(/disconnect/);
  });

  it("takes no input and is read-only", async () => {
    const { rpc } = await import("./helpers");
    const tools = ((await rpc("modern", "tools/list", {})).result as unknown as { tools: { name: string; inputSchema: { properties?: object }; annotations: Record<string, boolean> }[] }).tools;
    const tool = tools.find((t) => t.name === "list_my_companies");
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual([]);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.find((t) => t.name === "list_my_companies")?.name).toBeDefined();
    // And there is no tool whose name says it changes the company.
    expect(tools.map((t) => t.name).filter((n) => /switch|set_active|change_company/.test(n))).toEqual([]);
  });
});

describe("invite_member", () => {
  it("lets an admin invite an address, with an accept link and no email sent", async () => {
    for (const lane of LANES) {
      const admin = await createUser();
      const email = emailOf().toUpperCase();
      const reply = await callTool(lane, "invite_member", { email }, sendAs(admin));
      const result = out<{ invited: boolean; email: string; role: string; accept_url: string; expires_at: string; reused: boolean }>(reply);
      expect(result).toMatchObject({ invited: true, email: email.toLowerCase(), role: "member", reused: false });
      expect(result.accept_url.startsWith(`${BASE}/accept-invitation?id=`)).toBe(true);
      expect(text(reply)).toMatch(/No email was sent/);

      const [row] = await invitationRows(admin.orgId);
      expect(row).toMatchObject({ email: email.toLowerCase(), role: "member", status: "pending" });
      const days = (new Date(row.expiresAt).getTime() - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThan(7.1);
    }
  });

  it("returns the same open invitation for the same address, not a second one", async () => {
    const admin = await createUser();
    const email = emailOf();
    const first = out<{ accept_url: string }>(await call(admin, "invite_member", { email }));
    const again = out<{ accept_url: string; reused: boolean }>(await call(admin, "invite_member", { email: email.toUpperCase() }));
    expect(again.reused).toBe(true);
    expect(again.accept_url).toBe(first.accept_url);
    expect(await invitationRows(admin.orgId)).toHaveLength(1);
  });

  it("can invite an admin, and refuses anyone who is already in the company", async () => {
    const admin = await createUser();
    const colleague = await createUser();
    await addMember(admin.orgId, colleague.userId, "member");
    expect(out<{ role: string }>(await call(admin, "invite_member", { email: emailOf(), role: "admin" })).role).toBe("admin");
    const dup = await call(admin, "invite_member", { email: colleague.email });
    expect(dup.result?.isError).toBe(true);
    expect(text(dup)).toMatch(/already a member/);
  });

  it("answers a member with a clear Forbidden (403) error and creates nothing", async () => {
    const admin = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    const reply = await call(asCompany(member, admin.orgId), "invite_member", { email: emailOf() });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/^Forbidden \(403\): /);
    expect(await invitationRows(admin.orgId)).toHaveLength(0);
  });

  it("refuses a bad address, a bad role and a company in the input", async () => {
    const admin = await createUser();
    const other = await createUser();
    for (const args of [{ email: "not-an-email" }, { email: emailOf(), role: "owner" }, { email: emailOf(), org_id: other.orgId }, {}]) {
      expect((await call(admin, "invite_member", args)).result?.isError, JSON.stringify(args)).toBe(true);
    }
    expect(await invitationRows(admin.orgId)).toHaveLength(0);
    expect(await invitationRows(other.orgId)).toHaveLength(0);
  });

  it("invites only into the caller's own company", async () => {
    const adminA = await createUser();
    const adminB = await createUser();
    await call(adminA, "invite_member", { email: emailOf() });
    expect(await invitationRows(adminA.orgId)).toHaveLength(1);
    expect(await invitationRows(adminB.orgId)).toHaveLength(0);
  });

  it("stops at 50 open invitations", async () => {
    const admin = await createUser();
    const db = await authAdapter();
    for (let i = 0; i < 50; i++) {
      await db.create({
        model: "invitation",
        data: { id: crypto.randomUUID(), organizationId: admin.orgId, email: emailOf(), role: "member", status: "pending", expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(), inviterId: admin.userId },
      });
    }
    const reply = await call(admin, "invite_member", { email: emailOf() });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/50 open invitations/);
  }, 60_000);

  it("is not read-only, not destructive and says what it does not do", async () => {
    const { rpc } = await import("./helpers");
    const tools = ((await rpc("modern", "tools/list", {})).result as unknown as { tools: { name: string; description: string; annotations: Record<string, boolean> }[] }).tools;
    const tool = tools.find((t) => t.name === "invite_member");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tool?.description).toMatch(/sends NO email/);
    expect(tool?.description).toMatch(/Forbidden \(403\)/);
  });
});

describe("remove_member", () => {
  it("removes the person, and their very next call is refused", async () => {
    const admin = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    const theirs = asCompany(member, admin.orgId);
    // They work today.
    expect((await call(theirs, "get_company_settings")).result?.isError).not.toBe(true);

    const reply = await call(admin, "remove_member", { email: member.email });
    expect(out<{ removed: boolean; email: string; role: string }>(reply)).toEqual({ removed: true, email: member.email, role: "member" });
    expect((await memberRows(admin.orgId)).map((m) => m.userId)).toEqual([admin.userId]);

    // The same token, the very next call: refused with a 403.
    const next = await sendAs(theirs)(MCP, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(next.status).toBe(403);
  });

  it("ends their saved approvals and refresh tokens for this company only", async () => {
    const admin = await createUser();
    const otherCo = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    await addMember(otherCo.orgId, member.userId, "member");
    await env.DB.prepare('insert into "oauthClient" ("id","clientId","redirectUris") values (?1, ?2, ?3)').bind("c1", "client-1", "[]").run();
    const now = new Date().toISOString();
    for (const orgId of [admin.orgId, otherCo.orgId]) {
      await env.DB.prepare('insert into "oauthConsent" ("id","clientId","userId","referenceId","scopes","createdAt","updatedAt") values (?1,?2,?3,?4,?5,?6,?6)')
        .bind(`consent-${orgId}`, "client-1", member.userId, orgId, "openid", now).run();
      await env.DB.prepare('insert into "oauthRefreshToken" ("id","token","clientId","userId","referenceId","expiresAt","createdAt","scopes") values (?1,?2,?3,?4,?5,?6,?6,?7)')
        .bind(`rt-${orgId}`, `token-${orgId}`, "client-1", member.userId, orgId, now, "openid").run();
    }
    await call(admin, "remove_member", { email: member.email });
    const left = async (table: string) => (await env.DB.prepare(`select "referenceId" from "${table}" where "userId" = ?1`).bind(member.userId).all<{ referenceId: string }>()).results.map((r) => r.referenceId);
    // Gone for the company they were removed from, untouched for the other.
    expect(await left("oauthConsent")).toEqual([otherCo.orgId]);
    expect(await left("oauthRefreshToken")).toEqual([otherCo.orgId]);
    // And they are still a member of the other company.
    expect((await memberRows(otherCo.orgId)).map((m) => m.userId)).toContain(member.userId);
  });

  it("answers a member with a clear Forbidden (403) error and removes nobody", async () => {
    const admin = await createUser();
    const a = await createUser();
    const b = await createUser();
    await addMember(admin.orgId, a.userId, "member");
    await addMember(admin.orgId, b.userId, "member");
    const reply = await call(asCompany(a, admin.orgId), "remove_member", { email: b.email });
    expect(text(reply)).toMatch(/^Forbidden \(403\): /);
    expect(await memberRows(admin.orgId)).toHaveLength(3);
  });

  it("cannot reach a person in another company, and does not say whether they exist", async () => {
    const adminA = await createUser();
    const outsider = await createUser();
    const nobody = await call(adminA, "remove_member", { email: emailOf() });
    const elsewhere = await call(adminA, "remove_member", { email: outsider.email });
    expect(nobody.result?.isError).toBe(true);
    // The same words but for the address typed.
    expect(text(elsewhere).replace(outsider.email, "X")).toBe(text(nobody).replace(/[^ ]+@example\.com/, "X"));
    expect((await memberRows(outsider.orgId)).map((m) => m.userId)).toEqual([outsider.userId]);
  });

  it("keeps the company's last admin, and lets an admin go once another exists", async () => {
    const admin = await createUser();
    const second = await createUser();
    const only = await call(admin, "remove_member", { email: admin.email });
    expect(only.result?.isError).toBe(true);
    expect(text(only)).toMatch(/only admin/);

    await addMember(admin.orgId, second.userId, "admin");
    expect(out<{ removed: boolean }>(await call(asCompany(second, admin.orgId), "remove_member", { email: admin.email })).removed).toBe(true);
  });

  it("is destructive, repeats safely and takes an email, never a company or user id", async () => {
    const { rpc } = await import("./helpers");
    const tools = ((await rpc("modern", "tools/list", {})).result as unknown as { tools: { name: string; inputSchema: { properties: object }; annotations: Record<string, boolean> }[] }).tools;
    const tool = tools.find((t) => t.name === "remove_member");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    // The person is named by email only. confirmation_token (step 16) is the proof of a person's yes, not a company or user.
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["email", "confirmation_token"]);
    const admin = await createUser();
    const member = await createUser();
    await addMember(admin.orgId, member.userId, "member");
    await call(admin, "remove_member", { email: member.email });
    const again = await call(admin, "remove_member", { email: member.email });
    expect(again.result?.isError).toBe(true);
    expect(text(again)).toMatch(/not a member/);
    await removeMember(admin.orgId, member.userId);
  });
});

describe("accepting an invitation on a signed-in page", () => {
  async function invite(role: "member" | "admin" = "member") {
    const admin = await createUser();
    const invitee = await createUser(emailOf());
    const url = out<{ accept_url: string }>(await call(admin, "invite_member", { email: invitee.email, role })).accept_url;
    return { admin, invitee, url, id: new URL(url).searchParams.get("id") as string };
  }
  const post = (id: string, cookie: string | undefined, origin: string | null = BASE) =>
    exports.default.fetch(`${BASE}/accept-invitation`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify({ id }),
    });
  const view = (url: string, cookie?: string) => exports.default.fetch(url, { headers: cookie ? { Cookie: cookie } : {} });

  it("asks a signed-out visitor to sign in, and shows nothing about the invitation", async () => {
    const { url, admin } = await invite();
    const response = await view(url);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("Sign in");
    const [company] = await (await authAdapter()).findMany<{ name: string }>({ model: "organization", where: [{ field: "id", value: admin.orgId }] });
    expect(html).not.toContain(company.name);
  });

  it("lets the invited person join with the role they were invited for, once", async () => {
    const { invitee, admin, url, id } = await invite("admin");
    const cookie = await sessionCookie(invitee.email);
    const page = await (await view(url, cookie)).text();
    expect(page).toContain("Accept");
    expect(page).toContain("an admin");

    const response = await post(id, cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, role: "admin" });
    expect((await memberRows(admin.orgId)).find((m) => m.userId === invitee.userId)?.role).toBe("admin");
    expect((await invitationRows(admin.orgId))[0].status).toBe("accepted");

    // The same link again does nothing more, and still says nothing useful to a replay.
    expect((await post(id, cookie)).status).toBe(403);
    expect((await memberRows(admin.orgId)).filter((m) => m.userId === invitee.userId)).toHaveLength(1);

    // They can now connect to the company, and see it in their list.
    const companies = out<{ companies: { id: string }[] }>(await call(asCompany(invitee, admin.orgId), "list_my_companies")).companies;
    expect(companies.map((c) => c.id)).toContain(admin.orgId);
  });

  it("accepts an address in a different letter case", async () => {
    const admin = await createUser();
    const invitee = await createUser(emailOf());
    await call(admin, "invite_member", { email: invitee.email.toUpperCase() });
    const [row] = await invitationRows(admin.orgId);
    const response = await post(row.id, await sessionCookie(invitee.email));
    expect(response.status).toBe(200);
  });

  it("refuses a signed-in user whose email is not the invited one, and shows them nothing", async () => {
    const { admin, id, url } = await invite();
    const stranger = await createUser(emailOf());
    const cookie = await sessionCookie(stranger.email);
    const html = await (await view(url, cookie)).text();
    expect(html).toContain("not valid");
    const [company] = await (await authAdapter()).findMany<{ name: string }>({ model: "organization", where: [{ field: "id", value: admin.orgId }] });
    expect(html).not.toContain(company.name);

    expect((await post(id, cookie)).status).toBe(403);
    expect((await memberRows(admin.orgId)).map((m) => m.userId)).toEqual([admin.userId]);
    expect((await invitationRows(admin.orgId))[0].status).toBe("pending");
  });

  it("refuses an unknown id, an expired invitation and a malformed id the same way", async () => {
    const admin = await createUser();
    const invitee = await createUser(emailOf());
    const db = await authAdapter();
    const expired = crypto.randomUUID();
    await db.create({
      model: "invitation",
      data: { id: expired, organizationId: admin.orgId, email: invitee.email, role: "member", status: "pending", expiresAt: new Date(Date.now() - 1000), createdAt: new Date(), inviterId: admin.userId },
    });
    const cookie = await sessionCookie(invitee.email);
    const answers = [];
    for (const id of [expired, crypto.randomUUID()]) {
      const r = await post(id, cookie);
      answers.push([r.status, await r.json()]);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0][0]).toBe(403);
    expect((await post("x", cookie)).status).toBe(400);
    expect((await memberRows(admin.orgId)).map((m) => m.userId)).toEqual([admin.userId]);
  });

  it("needs a signed-in browser that came from this server's own page", async () => {
    const { invitee, id, admin } = await invite();
    const cookie = await sessionCookie(invitee.email);
    expect((await post(id, undefined)).status).toBe(401);
    expect((await post(id, cookie, null)).status).toBe(403);
    expect((await post(id, cookie, "https://evil.example")).status).toBe(403);
    const notJson = await exports.default.fetch(`${BASE}/accept-invitation`, { method: "POST", headers: { Origin: BASE, Cookie: cookie, "Content-Type": "text/plain" }, body: JSON.stringify({ id }) });
    expect(notJson.status).toBe(415);
    expect((await memberRows(admin.orgId)).map((m) => m.userId)).toEqual([admin.userId]);
  });

  it("is a page that cannot be framed or given a script from elsewhere", async () => {
    const { url } = await invite();
    const headers = (await view(url)).headers;
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("cache-control")).toBe("no-store");
  });
});
