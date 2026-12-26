import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessToken, addMember, createUser, removeMember, setRole } from "./auth-helpers";
import { callTool, LANES, type Send } from "./helpers";

// list_company_members is for admins only. A member gets a clear 403-style error.

function sendAs(who: { userId: string; orgId: string }): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}

interface MembersResult {
  total: number;
  members: { userId: string; role: string; email: string; name: string }[];
  nextOffset?: number;
}

describe("list_company_members", () => {
  it("lists the company's people, with roles, for an admin", async () => {
    for (const lane of LANES) {
      const admin = await createUser();
      const colleague = await createUser();
      await addMember(admin.orgId, colleague.userId, "member");

      const reply = await callTool(lane, "list_company_members", {}, sendAs(admin));
      expect(reply.result?.isError).not.toBe(true);
      const result = reply.result?.structuredContent as unknown as MembersResult;
      expect(result.total).toBe(2);
      expect(Object.fromEntries(result.members.map((m) => [m.userId, m.role]))).toEqual({
        [admin.userId]: "admin",
        [colleague.userId]: "member",
      });
      expect(result.members[0]?.email).toContain("@");
    }
  });

  it("answers a member with a clear Forbidden (403) error and no names", async () => {
    for (const lane of LANES) {
      const admin = await createUser();
      const member = await createUser();
      await addMember(admin.orgId, member.userId, "member");

      const reply = await callTool(
        lane,
        "list_company_members",
        {},
        sendAs({ userId: member.userId, orgId: admin.orgId }),
      );
      expect(reply.result?.isError).toBe(true);
      const text = reply.result?.content?.[0]?.text ?? "";
      expect(text).toContain("Forbidden (403)");
      expect(text).toContain("Ask an admin");
      // Nothing about the company's people is in the refusal.
      expect(reply.result?.structuredContent).toBeUndefined();
      expect(text).not.toContain(admin.userId);
    }
  });

  it("refuses an admin who was demoted, on their very next call", async () => {
    const owner = await createUser();
    const colleague = await createUser();
    await addMember(owner.orgId, colleague.userId, "admin");
    const send = sendAs({ userId: colleague.userId, orgId: owner.orgId });

    const before = await callTool("modern", "list_company_members", {}, send);
    expect(before.result?.isError).not.toBe(true);

    await setRole(owner.orgId, colleague.userId, "member");
    const after = await callTool("modern", "list_company_members", {}, send);
    expect(after.result?.isError).toBe(true);
    expect(after.result?.content?.[0]?.text).toContain("Forbidden (403)");
  });

  it("stops answering a person who was removed from the company", async () => {
    const owner = await createUser();
    const colleague = await createUser();
    await addMember(owner.orgId, colleague.userId, "admin");
    await removeMember(owner.orgId, colleague.userId);

    const response = await sendAs({ userId: colleague.userId, orgId: owner.orgId })(
      "https://example.com/mcp",
      { method: "POST", body: "{}" },
    );
    expect(response.status).toBe(403);
  });

  it("only ever lists the company the person connected to", async () => {
    const mine = await createUser();
    const theirs = await createUser();

    // There is no company input. Naming one anyway changes nothing.
    const reply = await callTool(
      "modern",
      "list_company_members",
      { orgId: theirs.orgId },
      sendAs(mine),
    );
    expect(JSON.stringify(reply)).not.toContain(theirs.userId);
    const text = JSON.stringify(reply.result?.structuredContent ?? reply.result);
    expect(text).toContain(mine.userId);
  });

  it("pages through the list", async () => {
    const admin = await createUser();
    for (let i = 0; i < 2; i++) await addMember(admin.orgId, (await createUser()).userId, "member");

    const first = await callTool("modern", "list_company_members", { limit: 2 }, sendAs(admin));
    const page1 = first.result?.structuredContent as unknown as MembersResult;
    expect(page1.members).toHaveLength(2);
    expect(page1.total).toBe(3);
    expect(page1.nextOffset).toBe(2);

    const second = await callTool(
      "modern",
      "list_company_members",
      { limit: 2, offset: page1.nextOffset },
      sendAs(admin),
    );
    const page2 = second.result?.structuredContent as unknown as MembersResult;
    expect(page2.members).toHaveLength(1);
    expect(page2.nextOffset).toBeUndefined();
  });
});
