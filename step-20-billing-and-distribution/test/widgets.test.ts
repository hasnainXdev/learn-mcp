import { describe, expect, it } from "vitest";
import { callTool, defaultCaller, LANES, rpc } from "./helpers";
import { createUser } from "./auth-helpers";
import { exports } from "cloudflare:workers";
import { accessToken } from "./auth-helpers";
import { seedCompany } from "../scripts/seed-lib.ts";
import { asOwner } from "./db-helpers";

// The MCP Apps screens (step 9): which tools point at which screen, what the
// screens are allowed to contain, and that the plain-text answer is still there
// for a chat that cannot draw them.

const SCREEN_FOR_TOOL: Record<string, string> = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  show_order_form: "ui://stockroom/order-form.html",
  show_report_task: "ui://stockroom/task-status.html",
  show_dashboard: "ui://stockroom/dashboard.html",
  get_my_plan: "ui://stockroom/plan.html",
};
const MIME = "text/html;profile=mcp-app";

interface ToolEntry {
  name: string;
  description: string;
  _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
}

describe.each(LANES)("screens (%s clients)", (lane) => {
  it("names the screen on exactly the tools that have one, in the standard place", async () => {
    const tools = ((await rpc(lane, "tools/list", {})).result as unknown as { tools: ToolEntry[] }).tools;
    for (const tool of tools) {
      const expected = SCREEN_FOR_TOOL[tool.name];
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(expected);
      // The older key some hosts still read.
      expect(tool._meta?.["ui/resourceUri"], tool.name).toBe(expected);
    }
    // The model is told what each screen is, so it picks the right one.
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_orders.description).toMatch(/ORDERS TABLE/);
    expect(byName.get_sales_summary.description).toMatch(/SALES CHART/);
    expect(byName.show_order_form.description).toMatch(/form/i);
  });

  it("serves each screen as one self-contained HTML page with the MCP Apps type", async () => {
    const listed = ((await rpc(lane, "resources/list", {})).result as unknown as { resources: { uri: string; mimeType: string }[] }).resources;
    expect(listed.map((r) => r.uri).sort()).toEqual(Object.values(SCREEN_FOR_TOOL).sort());
    for (const resource of listed) {
      expect(resource.mimeType, resource.uri).toBe(MIME);
      const read = (await rpc(lane, "resources/read", { uri: resource.uri }, resource.uri)).result as unknown as { contents: { uri: string; mimeType: string; text: string }[] };
      const [content] = read.contents;
      expect(content.mimeType).toBe(MIME);
      const html = content.text;
      expect(html.startsWith("<!doctype html>")).toBe(true);
      // Under a megabyte, so a host will take it.
      expect(html.length).toBeLessThan(1_000_000);
      // Self-contained: the sandbox blocks outside scripts, styles and frames, so none may be asked for.
      expect(html, resource.uri).not.toMatch(/<script[^>]*\ssrc=/i);
      expect(html, resource.uri).not.toMatch(/<link[\s>]/i);
      expect(html, resource.uri).not.toMatch(/<iframe/i);
      // The page's own stylesheet (the code of React and ext-apps is not a stylesheet, so look at the page without it).
      const page = html.replace(/<script>[\s\S]*<\/script>/, "");
      expect(page, resource.uri).not.toMatch(/@import|url\(\s*["']?https?:/i);
      // Standard MCP Apps only: nothing that works in just one client.
      expect(html, resource.uri).not.toContain("window.openai");
      // No data and no secrets baked into the page.
      expect(html, resource.uri).not.toMatch(/Bearer |BETTER_AUTH|postgres:\/\//);
    }
  });

  it("serves the same page to every company: it holds no company's data", async () => {
    const other = await createUser();
    const asOther = (url: string, init: RequestInit) =>
      accessToken(other).then((token) => {
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return exports.default.fetch(url, { ...init, headers });
      });
    for (const uri of Object.values(SCREEN_FOR_TOOL)) {
      const mine = await rpc(lane, "resources/read", { uri }, uri);
      const theirs = await rpc(lane, "resources/read", { uri }, uri, asOther);
      expect(JSON.stringify(theirs.result)).toBe(JSON.stringify(mine.result));
    }
  });
});

describe("show_order_form", () => {
  it("offers the company's customers and products with today's prices, and passes the prefill through", async () => {
    const caller = await defaultCaller();
    await asOwner((client) => seedCompany(client, caller.orgId));
    const reply = await callTool("modern", "show_order_form", { customer_name: "Asha Traders", items: [{ product_name: "Cooking Oil 1L", quantity: 5 }] });
    expect(reply.result?.isError, JSON.stringify(reply)).not.toBe(true);
    const form = reply.result?.structuredContent as unknown as {
      customers: { customer_id: number; name: string }[];
      products: { product_id: number; name: string; list_price: number }[];
      truncated: boolean;
      prefill: { customer_name?: string; items: { product_name: string; quantity: number }[] };
    };

    const expected = await asOwner(async (client) => ({
      customers: (await client.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [caller.orgId])).rows[0].n as number,
      oil: (await client.query("SELECT list_price::float8 AS p FROM products WHERE org_id = $1 AND name = 'Cooking Oil 1L'", [caller.orgId])).rows[0].p as number,
    }));
    expect(form.customers).toHaveLength(expected.customers);
    expect(form.products.find((p) => p.name === "Cooking Oil 1L")?.list_price).toBe(expected.oil);
    expect(form.truncated).toBe(false);
    expect(form.prefill).toEqual({ customer_name: "Asha Traders", items: [{ product_name: "Cooking Oil 1L", quantity: 5 }] });
    // A chat that cannot draw the form still gets words, and nothing was saved by opening it.
    expect(reply.result?.content?.[0]?.text).toMatch(/nothing is saved until/i);
    const orders = await asOwner(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [caller.orgId])).rows[0].n as number);
    expect(orders).toBe(120);
  });

  it("refuses unknown fields and bad quantities", async () => {
    for (const args of [{ org_id: "x" }, { items: [{ product_name: "Cooking Oil 1L", quantity: 0 }] }, { items: [{ product_name: "x", quantity: 1, price: 1 }] }]) {
      const reply = await callTool("modern", "show_order_form", args);
      expect(reply.result?.isError ?? reply.error !== undefined, JSON.stringify(args)).toBeTruthy();
    }
  });
});

// Rules for the screens' own source (widgets/*.tsx). They run in the user's chat, so
// they are held to the strictest rules, and a change that breaks one fails here.
const screenSources = import.meta.glob<string>("../widgets/*.tsx", { query: "?raw", import: "default", eager: true });

describe("the screens' source", () => {
  it("has the screens, the parts they share and a shared helper", () => {
    expect(Object.keys(screenSources).map((p) => p.split("/").pop()).sort()).toEqual(["dashboard.tsx", "order-form.tsx", "orders-table.tsx", "parts.tsx", "plan.tsx", "sales-chart.tsx", "shared.tsx", "task-status.tsx"]);
  });

  it.each(Object.entries(screenSources))("%s draws text as text and reaches the server only through the host", (path, source) => {
    // Raw HTML from data is how a customer's name becomes a script (practice question 7).
    expect(source, path).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
    // The page may reach the server only by app.callServerTool (the host adds the token and company).
    expect(source, path).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|navigator\.sendBeacon|EventSource/);
    // Blocked by the sandbox, or client-specific.
    expect(source, path).not.toMatch(/window\.open\b|window\.openai|localStorage|sessionStorage|document\.cookie/);
  });

  it("never sends a company, user or price to create_order", () => {
    const form = screenSources["../widgets/order-form.tsx"];
    const call = /"create_order",\s*\{([^}]*)\}/s.exec(form)?.[1] ?? "";
    expect(call).toMatch(/customer_id/);
    expect(call).not.toMatch(/org|user|price|tenant/i);
    expect(form).not.toMatch(/unit_price/);
  });
});
