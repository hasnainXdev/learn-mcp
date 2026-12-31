import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-lib.ts";
import { QUESTION_IDS } from "../src/sales/questions";
import { accessToken, createUser, type TestUser } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { callTool, defaultCaller, LANES, rpc, type Send, type ToolReply } from "./helpers";

// The three sales tools, called through /mcp the way Claude and ChatGPT call
// them, against a real Postgres that holds the migrated demo data.

function sendAs(who: TestUser): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}

interface Answer {
  question: string;
  columns: string[];
  rows: Record<string, string | number | null>[];
  rowCount: number;
}
interface Comparison {
  flat: Answer["rows"];
  normalized: Answer["rows"];
  comparison: {
    identicalRows: number;
    onlyInFlat: Answer["rows"];
    onlyInNormalized: Answer["rows"];
    differentValues: { row: string; column: string; flat: unknown; normalized: unknown }[];
  };
  anomalies: { kind: string; count: number; examples: string[]; finding: string }[];
}

const structured = <T>(reply: ToolReply) => {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
  return reply.result?.structuredContent as unknown as T;
};
const text = (reply: ToolReply) => reply.result?.content?.[0]?.text ?? "";

let alice: TestUser; // company A: the demo data, as the seed script copies it
let bob: TestUser; // company B: the same data with every quantity doubled
let carol: TestUser; // company C: no sales data at all

beforeAll(async () => {
  alice = { userId: (await defaultCaller()).userId, orgId: (await defaultCaller()).orgId };
  bob = await createUser();
  carol = await createUser();
  await asOwner(async (client) => {
    await seedCompany(client, alice.orgId);
    await seedCompany(client, bob.orgId);
    await client.query("UPDATE order_items SET quantity = quantity * 2 WHERE org_id = $1", [bob.orgId]);
  });
});

describe("the tools list", () => {
  // The tools that change data: an order, the company settings, who is in the company.
  const WRITES = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "confirm_report", "request_upgrade"];
  it.each(LANES)("has the sales tools, read-only except the ones that change data (%s clients)", async (lane) => {
    const reply = await rpc(lane, "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown> }; annotations: Record<string, boolean> }[];
    }).tools;

    expect(tools.map((t) => t.name).sort()).toEqual([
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
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(!WRITES.includes(tool.name));
      // Only removing a person, and replacing a policy document (which discards the old version), delete anything.
      expect(tool.annotations.destructiveHint, tool.name).toBe(["remove_member", "add_policy_document", "clear_draft"].includes(tool.name));
    }
  });

  it("takes no SQL, company or user as input, and says when to use each tool", async () => {
    const reply = await rpc("modern", "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
    }).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(Object.keys(byName.describe_schema.inputSchema.properties)).toEqual(["table"]);
    expect(Object.keys(byName.answer_business_question.inputSchema.properties).sort()).toEqual(["from_date", "limit", "question", "to_date"]);
    expect(Object.keys(byName.compare_designs.inputSchema.properties).sort()).toEqual(["from_date", "limit", "question", "to_date"]);
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const names = Object.keys(byName[name].inputSchema.properties).join(" ");
      expect(names).not.toMatch(/sql|query|org|company|user|tenant/i);
      expect(byName[name].description).toMatch(/Use (it )?when|Use for|Use it/);
    }
    // The ten questions are listed for the model in the description.
    for (const id of QUESTION_IDS) expect(byName.answer_business_question.description).toContain(id);
  });
});

describe("describe_schema", () => {
  it.each(LANES)("describes all six tables with keys that include the company (%s clients)", async (lane) => {
    const { tables } = structured<{ tables: { table: string; rowsInYourCompany: number; primaryKey: string[]; foreignKeys: { columns: string[] }[] }[] }>(
      await callTool(lane, "describe_schema", {}),
    );
    expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items", "flat_sales"].map((t) => (t === "flat_sales" ? "staging.flat_sales" : t)));
    const items = tables.find((t) => t.table === "order_items");
    expect(items?.primaryKey).toEqual(["org_id", "order_id", "line_no"]);
    expect(items?.foreignKeys.map((f) => f.columns)).toEqual([["org_id", "order_id"], ["org_id", "product_id"]]);
    expect(Object.fromEntries(tables.map((t) => [t.table, t.rowsInYourCompany]))).toEqual({
      customers: 12, categories: 5, products: 16, orders: 120, order_items: 244, "staging.flat_sales": 239,
    });
  });

  it("describes one table, and explains unit_price", async () => {
    const reply = await callTool("modern", "describe_schema", { table: "order_items" });
    const { tables } = structured<{ tables: { table: string; columns: { name: string; note?: string }[] }[] }>(reply);
    expect(tables).toHaveLength(1);
    expect(tables[0].columns.find((c) => c.name === "unit_price")?.note).toMatch(/never rewrites past revenue/);
    expect(text(reply)).toContain("org_id");
  });

  it("counts only the signed-in company's rows", async () => {
    const bobs = structured<{ tables: { table: string; rowsInYourCompany: number }[] }>(await callTool("modern", "describe_schema", {}, sendAs(bob)));
    const carols = structured<{ tables: { table: string; rowsInYourCompany: number }[] }>(await callTool("modern", "describe_schema", {}, sendAs(carol)));
    expect(bobs.tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(120);
    expect(carols.tables.every((t) => t.rowsInYourCompany === 0)).toBe(true);
  });

  it("refuses a table that is not on the list", async () => {
    const reply = await callTool("modern", "describe_schema", { table: "pg_authid" });
    expect(reply.result?.isError).toBe(true);
  });
});

describe("answer_business_question", () => {
  it.each(QUESTION_IDS)("answers %s from the normalized tables", async (id) => {
    const answer = structured<Answer>(await callTool("modern", "answer_business_question", { question: id }));
    expect(answer.question).toBe(id);
    expect(answer.rowCount).toBe(answer.rows.length);
    expect(answer.rowCount).toBeGreaterThan(0);
    for (const row of answer.rows) expect(Object.keys(row)).toEqual(answer.columns);
  });

  it.each(LANES)("gives exact figures (%s clients)", async (lane) => {
    const months = structured<Answer>(await callTool(lane, "answer_business_question", { question: "monthly_revenue" }));
    expect(months.rows).toHaveLength(12);
    expect(months.rows.map((r) => r.month)).toEqual(["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    const total = months.rows.reduce((sum, r) => sum + (r.revenue as number), 0);
    expect(Math.round(total * 100) / 100).toBe(7275.3);
    expect(months.rows.reduce((sum, r) => sum + (r.orders as number), 0)).toBe(120);

    const average = structured<Answer>(await callTool(lane, "answer_business_question", { question: "average_order_value" }));
    expect(average.rows).toEqual([{ scope: "all orders", orders: 120, revenue: 7275.3, average_order_value: 60.63 }]);
  });

  it("lists products whose price changed: Cooking Oil, charged 3.20 then 3.60", async () => {
    const answer = structured<Answer>(await callTool("modern", "answer_business_question", { question: "price_changes" }));
    expect(answer.rows).toMatchObject([{ product: "Cooking Oil 1L", list_price: 3.6, lowest_charged: 3.2, highest_charged: 3.6 }]);
  });

  it("respects limit and puts the best first", async () => {
    const top = structured<Answer>(await callTool("modern", "answer_business_question", { question: "top_products", limit: 3 }));
    expect(top.rows).toHaveLength(3);
    const revenues = top.rows.map((r) => r.revenue as number);
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
  });

  it("filters by date", async () => {
    const january = structured<Answer>(await callTool("modern", "answer_business_question", { question: "monthly_revenue", from_date: "2026-01-01", to_date: "2026-01-31" }));
    expect(january.rows.map((r) => r.month)).toEqual(["2026-01"]);

    const none = await callTool("modern", "answer_business_question", { question: "monthly_revenue", from_date: "2030-01-01" });
    expect(structured<Answer>(none).rowCount).toBe(0);
    expect(text(none)).toContain("No sales matched");
  });

  it("explains bad filters as tool errors the model can fix", async () => {
    const backwards = await callTool("modern", "answer_business_question", { question: "monthly_revenue", from_date: "2026-03-01", to_date: "2026-02-01" });
    expect(backwards.result?.isError).toBe(true);
    expect(text(backwards)).toContain("from_date (2026-03-01) is after to_date");

    for (const bad of [{ from_date: "2026-02-31" }, { from_date: "last week" }, { limit: 0 }, { limit: 500 }]) {
      const reply = await callTool("modern", "answer_business_question", { question: "top_products", ...bad });
      expect(reply.result?.isError).toBe(true);
    }
  });

  it("only runs the named questions: SQL in place of a name is refused and nothing changes", async () => {
    const attack = await callTool("modern", "answer_business_question", { question: "monthly_revenue; DROP TABLE orders; --" });
    expect(attack.result?.isError).toBe(true);
    const still = structured<{ tables: { table: string; rowsInYourCompany: number }[] }>(await callTool("modern", "describe_schema", {}));
    expect(still.tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(120);
  });
});

describe("each company sees only its own data", () => {
  it("answers each company from its own rows", async () => {
    const a = structured<Answer>(await callTool("modern", "answer_business_question", { question: "average_order_value" }, sendAs(alice)));
    const b = structured<Answer>(await callTool("modern", "answer_business_question", { question: "average_order_value" }, sendAs(bob)));
    expect(a.rows[0].revenue).toBe(7275.3);
    // Bob's quantities were doubled in his rows only.
    expect(b.rows[0].revenue).toBe(14550.6);
  });

  it("ignores a company id in the arguments: the company comes only from the token", async () => {
    const reply = await callTool("modern", "answer_business_question", { question: "average_order_value", org_id: bob.orgId, orgId: bob.orgId }, sendAs(alice));
    expect(structured<Answer>(reply).rows[0].revenue).toBe(7275.3);
  });

  it("tells a company with no data that nothing is loaded, instead of inventing figures", async () => {
    const reply = await callTool("modern", "answer_business_question", { question: "monthly_revenue" }, sendAs(carol));
    expect(structured<Answer>(reply).rowCount).toBe(0);
    expect(text(reply)).toContain("no sales data loaded");

    const compare = await callTool("modern", "compare_designs", { question: "monthly_revenue" }, sendAs(carol));
    expect(compare.result?.isError).toBe(true);
    expect(text(compare)).toContain("Nothing to compare");
  });

  it("compares a company's own spreadsheet with its own tables", async () => {
    const a = structured<Comparison>(await callTool("modern", "compare_designs", { question: "monthly_revenue" }, sendAs(alice)));
    const b = structured<Comparison>(await callTool("modern", "compare_designs", { question: "monthly_revenue" }, sendAs(bob)));
    // Bob doubled his normalized quantities only, so his two designs now disagree on every month,
    // while Alice's agree.
    expect(a.comparison.differentValues).toEqual([]);
    expect(b.comparison.differentValues.length).toBeGreaterThan(0);
  });
});

describe("compare_designs", () => {
  it.each(QUESTION_IDS)("runs %s against both designs", async (id) => {
    const result = structured<Comparison>(await callTool("modern", "compare_designs", { question: id, limit: 50 }));
    expect(result.flat.length).toBeGreaterThan(0);
    expect(result.normalized.length).toBeGreaterThan(0);
  });

  it("agrees where the flat design is good enough, and says so", async () => {
    const reply = await callTool("modern", "compare_designs", { question: "monthly_revenue" });
    const result = structured<Comparison>(reply);
    expect(result.comparison.identicalRows).toBe(12);
    expect(result.comparison.differentValues).toEqual([]);
    expect(text(reply)).toContain("identical");
  });

  it("shows the update anomaly: one customer, two cities in the flat answer", async () => {
    const result = structured<Comparison>(await callTool("modern", "compare_designs", { question: "best_customers", limit: 50 }));
    expect(result.comparison.differentValues).toEqual([
      { row: "Zainab Mart", column: "city", flat: "Islamabad / Lahore", normalized: "Islamabad" },
    ]);
  });

  it("shows the several-values-in-a-cell problem: bundles become odd 'products'", async () => {
    const result = structured<Comparison>(await callTool("modern", "compare_designs", { question: "top_products", limit: 50 }));
    const odd = result.comparison.onlyInFlat.map((r) => r.product as string).sort();
    expect(odd).toEqual([
      "Basmati Rice 5kg, Red Lentils 1kg",
      "Dish Soap 750ml, Laundry Powder 2kg",
      "Shampoo 400ml, Toothpaste 150g",
      "Sugar 1kg, Black Tea 500g",
    ]);
    // The single products undercount in the flat answer: their bundle sales are hidden in the odd rows.
    expect(result.comparison.differentValues.some((d) => d.row === "Basmati Rice 5kg" && d.column === "units")).toBe(true);
  });

  it("reports the flaws of the flat spreadsheet it found", async () => {
    const { anomalies } = structured<Comparison>(await callTool("modern", "compare_designs", { question: "customers_by_city" }));
    const byKind = Object.fromEntries(anomalies.map((a) => [a.kind, a]));
    expect(byKind.several_values_in_a_cell.count).toBe(5);
    expect(byKind.update.count).toBe(1);
    expect(byKind.update.examples).toEqual(["Zainab Mart (Islamabad and Lahore)"]);
    expect(byKind.price.examples).toEqual(["Cooking Oil 1L (3.20 and 3.60)"]);
    expect(byKind.delete.finding).toMatch(/exist only on a single order/);
    expect(byKind.insert.finding).toMatch(/no place for a product or customer without an order/);
    expect(byKind.repeated_data.count).toBe(239);
  });
});

describe("when the database fails", () => {
  it("returns a clear tool error that hides the connection details", async () => {
    const saved = env.HYPERDRIVE;
    Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: "postgres://postgres:secret-password@127.0.0.1:1/postgres" }, configurable: true, writable: true });
    try {
      for (const [name, args] of [["describe_schema", {}], ["answer_business_question", { question: "monthly_revenue" }], ["compare_designs", { question: "monthly_revenue" }]] as const) {
        const reply = await callTool("modern", name, args);
        expect(reply.result?.isError).toBe(true);
        expect(text(reply)).toContain("temporarily unavailable");
        expect(text(reply)).not.toContain("secret-password");
        expect(text(reply)).not.toContain("127.0.0.1");
      }
    } finally {
      Object.defineProperty(env, "HYPERDRIVE", { value: saved, configurable: true, writable: true });
    }
  });
});
