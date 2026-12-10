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
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
    ]);
    // create_order is the only tool that changes data; every other one is read-only.
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(tool.name !== "create_order");
  });

  it("no longer has the notes store: sign-in data in D1, business data in Neon", () => {
    expect("NOTES" in env).toBe(false);
    expect("DB" in env).toBe(true);
    expect("HYPERDRIVE" in env).toBe(true);
    // The Worker holds no database password of its own: Hyperdrive does.
    expect("DATABASE_URL" in env).toBe(false);
  });
});
