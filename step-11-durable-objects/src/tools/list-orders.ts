import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { dateSchema } from "../sales/filters";
import { textTable } from "../sales/format";
import { decodeCursor, listOrders, type Cursor } from "../sales/orders";
import { hasSalesData } from "../sales/summary";
import { toolError } from "../tool-errors";
import { ORDERS_TABLE_URI } from "../widgets/uris";

const inputSchema = z.object({
  from_date: dateSchema.optional().describe("Only orders on or after this day, as YYYY-MM-DD. Leave it out for no start limit."),
  to_date: dateSchema.optional().describe("Only orders on or before this day, as YYYY-MM-DD. Leave it out for no end limit."),
  customer: z
    .string()
    .trim()
    .min(2, "customer needs at least 2 characters. Use part of the customer's name or email.")
    .max(60, "customer is too long. Use part of the customer's name or email, 60 characters at most.")
    .optional()
    .describe("Only orders from customers whose name or email contains this text, for example 'asha'. Not case sensitive."),
  product: z
    .string()
    .trim()
    .min(2, "product needs at least 2 characters. Use part of a product name.")
    .max(60, "product is too long. Use part of a product name, 60 characters at most.")
    .optional()
    .describe("Only orders that include a product whose name contains this text, for example 'sugar'. The order is still shown with all its lines. Not case sensitive."),
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit is too small. Use a whole number from 1 to 50.")
    .max(50, "limit is too large. Use a whole number from 1 to 50.")
    .default(20)
    .describe("How many orders per page, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .max(200, "cursor is too long. Pass back exactly the next_cursor you were given.")
    .optional()
    .describe("To get the next page, pass the next_cursor from the previous page exactly as it was returned. Leave it out for the first page. Never make one up."),
});

const outputSchema = z.object({
  orders: z
    .array(
      z.object({
        order_id: z.number().describe("The order number, unique within the company."),
        order_date: z.string().describe("YYYY-MM-DD."),
        customer_id: z.number(),
        customer: z.string(),
        city: z.string(),
        lines: z.number().describe("How many product lines the order has."),
        units: z.number().describe("Total quantity across the lines."),
        total: z.number().describe("The order's total in US dollars, at the prices charged on that sale."),
      }),
    )
    .describe("This page of orders, newest first."),
  count: z.number().describe("How many orders are on this page."),
  has_more: z.boolean().describe("True when there are more orders after this page."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. Null on the last page."),
  filters: z.object({
    from_date: z.string().optional(),
    to_date: z.string().optional(),
    customer: z.string().optional(),
    product: z.string().optional(),
    limit: z.number(),
  }),
});

export function registerListOrdersTool(server: McpServer): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders, a page at a time",
      description: `List the signed-in user's company's individual orders, newest first, one page at a time: each order's number, date, customer, number of lines, units and total in US dollars. Use it when the user wants to see, find or browse specific orders ("show my latest orders", "orders from Asha Traders in June", "which orders included sugar").

Filters (all optional, combined with AND): from_date and to_date (YYYY-MM-DD), customer (part of a name or email) and product (part of a product name). A page holds up to limit orders (default 20, at most 50). When has_more is true, call the tool again with the same filters and cursor set to the next_cursor you were given, to continue; keep going only as far as the user's question needs, and never invent a cursor. Report the figures as returned.

In a chat that can draw screens this opens an ORDERS TABLE the user can page through, so do not repeat every row in your reply: add one sentence on what stands out. In one that cannot, the text table in the result is the answer.

For totals and rankings ("revenue by month", "best customers") use get_sales_summary or answer_business_question instead: they add up the whole period, which paging through orders cannot do cheaply. This tool only reads and changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Hosts that draw MCP Apps show this screen; the rest ignore it and use the text.
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
    },
    withDatabaseErrors("list the orders", async (args, { orgId, userId }, ctx) => {
      if (args.from_date && args.to_date && args.from_date > args.to_date) {
        return toolError(`from_date (${args.from_date}) is after to_date (${args.to_date}). Swap them, or leave one out.`);
      }
      let cursor: Cursor | undefined;
      if (args.cursor !== undefined) {
        cursor = decodeCursor(args.cursor);
        if (!cursor) {
          return toolError("That cursor is not valid. Start again without a cursor, or pass back exactly the next_cursor of the previous page.");
        }
        // A cursor marks a place in one person's list at one company: refuse one
        // made for anyone else, and say how to carry on.
        if (cursor.o !== orgId || cursor.u !== userId) {
          return toolError("That cursor was made for a different person or company. Start again from page one, without a cursor.");
        }
      }

      const { page, hasData } = await forTenant(ctx, async (client) => {
        const page = await listOrders(client, orgId, {
          from: args.from_date,
          to: args.to_date,
          customer: args.customer,
          product: args.product,
          limit: args.limit,
          cursor,
          userId,
        });
        // An empty first page means two different things; say which.
        const hasData = page.orders.length > 0 || (await hasSalesData(client, orgId));
        return { page, hasData };
      });

      const filters = {
        ...(args.from_date ? { from_date: args.from_date } : {}),
        ...(args.to_date ? { to_date: args.to_date } : {}),
        ...(args.customer ? { customer: args.customer } : {}),
        ...(args.product ? { product: args.product } : {}),
        limit: args.limit,
      };

      let message: string;
      if (page.orders.length === 0) {
        message = !hasData
          ? "Your company has no sales data loaded yet, so there are no orders to list."
          : cursor
            ? "There are no more orders after that cursor."
            : "No orders matched those filters. Try a wider period or a shorter customer or product text.";
      } else {
        const table = textTable(
          ["order", "date", "customer", "city", "lines", "units", "total"],
          page.orders.map((o) => ({ order: o.order_id, date: o.order_date, customer: o.customer, city: o.city, lines: o.lines, units: o.units, total: o.total })),
        );
        const more = page.nextCursor
          ? `\nMore orders follow. For the next page call list_orders again with the same filters and cursor "${page.nextCursor}".`
          : "\nThat is the last page.";
        message = `${page.orders.length} order(s), newest first (US dollars):\n${table}${more}`;
      }

      return {
        content: [{ type: "text" as const, text: message }],
        structuredContent: {
          orders: page.orders,
          count: page.orders.length,
          has_more: page.nextCursor !== null,
          next_cursor: page.nextCursor,
          filters,
        },
      };
    }),
  );
}
