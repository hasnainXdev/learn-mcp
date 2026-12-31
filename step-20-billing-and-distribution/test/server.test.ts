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
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "confirm_report",
      "create_order",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_audit_log",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "remove_member",
      "request_upgrade",
      "search_sales_policy",
      "show_dashboard",
      "show_order_form",
      "show_report_task",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);
    // Six tools change data (an order, the company settings, the company playbook, who is in the company, a policy document); every other one is read-only.
    const writes = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "confirm_report", "request_upgrade"];
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writes.includes(tool.name));
  });

  it("no longer has the notes store: sign-in data in D1, business data in Neon", () => {
    expect("NOTES" in env).toBe(false);
    expect("DB" in env).toBe(true);
    expect("HYPERDRIVE" in env).toBe(true);
    // The Worker holds no database password of its own: Hyperdrive does.
    expect("DATABASE_URL" in env).toBe(false);
  });
});
