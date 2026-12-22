import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { createOrder, type OrderInput } from "../sales/create-order";
import { dateSchema } from "../sales/filters";
import { textTable } from "../sales/format";
import { toolError } from "../tool-errors";

// The one tool that changes data. Everything it accepts is checked before the
// database is touched, every problem is reported at once (so the model can fix
// them all in one retry), and nothing the model sends can set a price, a
// company or an order number: those come from the catalog, the verified token
// and the database.
//
// .strict() makes an unknown key an error instead of silently dropping it. That
// matters here: a model that sends "unit_price" must be told it is not accepted,
// not have the order created at a price the user did not expect.

const EARLIEST_DATE = "2000-01-01";

const lineSchema = z
  .object({
    product_id: z.number().int("product_id must be a whole number.").positive("product_id must be a positive whole number.").optional().describe("The product's id. Give this or product_name, not both."),
    product_name: z
      .string()
      .trim()
      .min(1, "product_name cannot be empty.")
      .max(100, "product_name is too long (100 characters at most).")
      .optional()
      .describe("The product's exact name, for example 'Cooking Oil 1L'. Not case sensitive. Give this or product_id, not both."),
    quantity: z
      .number()
      .int("quantity must be a whole number of units.")
      .min(1, "quantity must be at least 1.")
      .max(1000, "quantity is too large: 1000 units per line at most. Split a bigger request or check it with the user.")
      .describe("How many units, 1 to 1000."),
  })
  .strict();

const inputSchema = z
  .object({
    customer_id: z.number().int("customer_id must be a whole number.").positive("customer_id must be a positive whole number.").optional().describe("The customer's id (list_orders shows it on every order). Give this or customer_name, not both."),
    customer_name: z
      .string()
      .trim()
      .min(1, "customer_name cannot be empty.")
      .max(100, "customer_name is too long (100 characters at most).")
      .optional()
      .describe("The customer's exact name, for example 'Asha Traders'. Not case sensitive. Give this or customer_id, not both."),
    order_date: dateSchema.optional().describe("The day of the sale as YYYY-MM-DD. Leave it out for today. It cannot be in the future."),
    items: z
      .array(lineSchema)
      .min(1, "items needs at least one line.")
      .max(20, "items has too many lines: 20 at most. Split the order or check it with the user.")
      .describe("The lines of the order, one per product, 1 to 20. Each line is a product (by product_id or product_name) and a quantity. The price is never given: it is the product's current list price."),
  })
  .strict();

const outputSchema = z.object({
  created: z.literal(true),
  order: z.object({
    order_id: z.number().describe("The new order's number, unique within the company."),
    order_date: z.string().describe("YYYY-MM-DD."),
    customer_id: z.number(),
    customer: z.string(),
    city: z.string(),
    lines: z.array(
      z.object({
        line_no: z.number(),
        product_id: z.number(),
        product: z.string(),
        quantity: z.number(),
        unit_price: z.number().describe("The price charged per unit, in US dollars: the product's list price at this moment. It stays on this sale even if the list price changes later."),
        line_total: z.number().describe("quantity times unit_price, in US dollars."),
      }),
    ),
    units: z.number().describe("Total quantity across the lines."),
    total: z.number().describe("The order's total in US dollars."),
  }),
});

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// Everything that can be checked without the database.
function checkInput(args: z.infer<typeof inputSchema>): string[] {
  const problems: string[] = [];

  if ((args.customer_id === undefined) === (args.customer_name === undefined)) {
    problems.push(
      args.customer_id === undefined
        ? "Say which customer: give customer_id or customer_name."
        : "Give customer_id or customer_name, not both.",
    );
  }

  args.items.forEach((item, index) => {
    if ((item.product_id === undefined) === (item.product_name === undefined)) {
      problems.push(
        item.product_id === undefined
          ? `items[${index}]: say which product, with product_id or product_name.`
          : `items[${index}]: give product_id or product_name, not both.`,
      );
    }
  });

  if (args.order_date !== undefined) {
    if (args.order_date > today()) problems.push(`order_date ${args.order_date} is in the future. Use today (${today()}) or an earlier day, or leave it out.`);
    else if (args.order_date < EARLIEST_DATE) problems.push(`order_date ${args.order_date} is too long ago. Check the year.`);
  }
  return problems;
}

function refusal(problems: string[]) {
  return toolError(`The order was not created. Fix ${problems.length === 1 ? "this" : "these"} and call create_order again:\n${problems.map((p) => `- ${p}`).join("\n")}`);
}

export function registerCreateOrderTool(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description: `Record a new sales order for a customer of the signed-in user's company: one order with one or more product lines, saved together or not at all. Use it only when the user asks to create or record an order, and when you are not sure of the customer, the products or the quantities, check with the user first, because this saves a real record.

Give the customer as customer_id or customer_name, and each line as a product (product_id or product_name) with a quantity. order_date is optional and defaults to today. You never set a price: each line is charged the product's current list price, and that price stays on the sale even if the list price changes later. A name must match exactly (not case sensitive); if one does not, the error says so, and you can look the customer up with list_orders or a product with get_sales_summary (group_by product).

If the user wants a form to fill in, or has not given all the details, open show_order_form instead: it shows the form in the chat and saves through this tool when the user presses its button.

This tool creates a NEW order every time it is called, so do not call it again for the same order. If a call fails with a validation error nothing was saved: fix what the error lists and call again. If it fails because the database is unavailable, the order may or may not have been saved: check with list_orders before trying again. On success, tell the user the new order number and its total.`,
      inputSchema,
      outputSchema,
      // It adds a record and changes or deletes nothing that exists (not destructive),
      // but calling it twice makes two orders (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withDatabaseErrors(
      "create the order",
      async (args, { orgId }, ctx) => {
        const problems = checkInput(args);
        if (problems.length > 0) return refusal(problems);

        const input: OrderInput = {
          customer_id: args.customer_id,
          customer_name: args.customer_name,
          order_date: args.order_date ?? today(),
          items: args.items,
        };
        const result = await forTenant(ctx, (client) => createOrder(client, orgId, input), { write: true });
        if (!result.ok) return refusal(result.problems);

        const { order } = result;
        const table = textTable(
          ["line", "product", "quantity", "unit_price", "line_total"],
          order.lines.map((line) => ({ ...line })),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Created order ${order.order_id} for ${order.customer} (${order.city}) on ${order.order_date}: ${order.lines.length} line(s), ${order.units} unit(s), total ${order.total.toFixed(2)} US dollars. Each line was charged the product's current list price.\n${table}`,
            },
          ],
          structuredContent: { created: true as const, order },
        };
      },
      // Unlike a read, a failed write may have succeeded: the connection can drop
      // after the database saved the order. "Try again" would then create a second one.
      "The order may or may not have been saved. Do not retry yet: use list_orders to check whether it exists, and only create it again if it does not.",
    ),
  );
}
