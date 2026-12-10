import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessToken, addMember, createUser } from "./auth-helpers";
import { callTool, LANES, type Send } from "./helpers";

// Every request runs on its own copy of the server, and nothing about one
// request may show up in another. Twenty companies ask at the same moment: each
// answer must hold its own company's people and no one else's.

function sendAs(who: { userId: string; orgId: string }): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}

interface Members {
  total: number;
  members: { userId: string }[];
}

describe("stateless MCP server", () => {
  it.each(LANES)("keeps 20 concurrent callers apart (%s clients)", async (lane) => {
    const companies = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const admin = await createUser();
        const colleague = await createUser();
        await addMember(admin.orgId, colleague.userId, "member");
        return { admin, colleague };
      }),
    );

    // All 20 requests are in flight at the same time.
    const replies = await Promise.all(
      companies.map(({ admin }) => callTool(lane, "list_company_members", {}, sendAs(admin))),
    );

    replies.forEach((reply, i) => {
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).not.toBe(true);

      const { total, members } = reply.result?.structuredContent as unknown as Members;
      const ids = members.map((member) => member.userId).sort();
      const { admin, colleague } = companies[i];
      expect(total).toBe(2);
      expect(ids).toEqual([admin.userId, colleague.userId].sort());
      // Anyone from another company in this answer means state leaked between requests.
      for (const other of companies.filter((_, j) => j !== i)) {
        expect(ids).not.toContain(other.admin.userId);
        expect(ids).not.toContain(other.colleague.userId);
      }
    });
  });
});
