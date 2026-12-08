import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LANES, rpc } from "./helpers";

// What the server tells a client about itself.

describe("server", () => {
  it.each(LANES)("lists its tools with honest annotations (%s clients)", async (lane) => {
    const reply = await rpc(lane, "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; annotations?: Record<string, boolean> }[];
    }).tools;

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
    // Nothing here changes data.
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("no longer has the notes store: sign-in data in D1, business data in Neon", () => {
    expect("NOTES" in env).toBe(false);
    expect("DB" in env).toBe(true);
    expect("DATABASE_URL" in env).toBe(true);
  });
});
