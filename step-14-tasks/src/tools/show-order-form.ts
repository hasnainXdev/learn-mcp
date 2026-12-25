import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { orderFormOptions } from "../sales/catalog";
import { ORDER_FORM_URI } from "../widgets/uris";

// Opens the order form. It changes nothing: the form's own Submit button calls
// create_order, so the person sees the order, the prices and the total before
// anything is saved, and presses the button themselves.

const inputSchema = z
  .object({
    customer_name: z.string().trim().max(100, "customer_name is too long (100 characters at most).").optional().describe("Pre-select this customer if the user named one, for example 'Asha Traders'. Leave it out otherwise."),
    items: z
      .array(
        z
          .object({
            product_name: z.string().trim().min(1).max(100, "product_name is too long (100 characters at most)."),
            quantity: z.number().int("quantity must be a whole number.").min(1, "quantity must be at least 1.").max(1000, "quantity is too large: 1000 at most."),
          })
          .strict(),
      )
      .max(20, "items has too many lines: 20 at most.")
      .optional()
      .describe("Pre-fill lines the user already asked for, for example [{ product_name: 'Cooking Oil 1L', quantity: 5 }]. Leave it out to start with one empty line."),
  })
  .strict();

const outputSchema = z.object({
  customers: z.array(z.object({ customer_id: z.number(), name: z.string(), city: z.string() })).describe("The customers the form offers, by name."),
  products: z.array(z.object({ product_id: z.number(), name: z.string(), list_price: z.number().describe("Today's list price in US dollars.") })).describe("The products the form offers, by name."),
  truncated: z.boolean().describe("True when the company has more customers or products than the form lists."),
  prefill: z.object({
    customer_name: z.string().optional(),
    items: z.array(z.object({ product_name: z.string(), quantity: z.number() })),
  }),
});

export function registerShowOrderFormTool(server: McpServer): void {
  registerAppTool(
    server,
    "show_order_form",
    {
      title: "Show the new-order form",
      description: `Open an interactive form in the chat where the user fills in and saves a NEW order: pick a customer, add product lines with quantities, see the total, and press Create order. Use it when the user wants to create, record or enter an order and has not already given every detail, or says "open the order form". If they named a customer or products, pass them as customer_name and items so the form starts filled in. The form shows today's list prices and saves through create_order when the user presses its button.

This tool only opens the form and changes nothing. Do not also call create_order for the same order: the user saves it from the form. If the user gave you the exact customer, products and quantities and wants it recorded now without a form, call create_order directly instead. To look at existing orders use list_orders; for totals use get_sales_summary.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    withDatabaseErrors("open the order form", async (args, { orgId }, ctx) => {
      const options = await forTenant(ctx, (client) => orderFormOptions(client, orgId));
      const prefill = { ...(args.customer_name ? { customer_name: args.customer_name } : {}), items: args.items ?? [] };
      const text = `Order form opened with ${options.customers.length} customer(s) and ${options.products.length} product(s) to choose from${options.truncated ? " (the lists are cut; the company has more)" : ""}. The user fills it in and presses Create order; nothing is saved until then.`;
      return { content: [{ type: "text" as const, text }], structuredContent: { ...options, prefill } };
    }),
  );
}
