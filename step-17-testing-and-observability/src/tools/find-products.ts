import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, withDatabaseErrors } from "../db";
import { embed, similarityThreshold } from "../embeddings";
import { nearestProducts } from "../search/products";

const inputSchema = z.object({
  need: z
    .string()
    .trim()
    .min(3, "need is too short. Describe what the product is for, in a few words.")
    .max(300, "need is too long. Use 300 characters at most.")
    .describe("What the customer wants the product for, in plain words, for example 'something to wash dishes' or 'a cold drink for breakfast'."),
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 5.")
    .min(1, "limit is too small. Use a whole number from 1 to 5.")
    .max(5, "limit is too large. Use a whole number from 1 to 5.")
    .default(3)
    .describe("How many products to return, 1 to 5. Defaults to 3."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when no product description is close enough."),
  products: z.array(
    z.object({
      product_id: z.number(),
      name: z.string(),
      category: z.string(),
      list_price: z.number().describe("In US dollars."),
      description: z.string(),
      similarity: z.number().describe("1 is identical in meaning, 0 is unrelated."),
    }),
  ),
});

export function registerFindProductsTool(server: McpServer): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products by what they are for",
      description: `Find the signed-in user's company's products by meaning, from their descriptions: "something to wash dishes" finds Dish Soap even though the name is different. Use it when the user describes a need rather than a product name. For a known name, list_orders with its product filter is better.

Returns up to limit products (default 3, at most 5) with name, category, list price in US dollars and description, closest first. Name the products you recommend exactly as returned. If abstained is true, the catalog has nothing close: say the company does not seem to sell anything for that, and do not invent a product. This tool only reads and changes nothing.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("search the products", async (args, { orgId }, ctx) => {
      const [need] = await embed([args.need]);
      const hits = await forTenant(ctx, (client) => nearestProducts(client, orgId, need, args.limit));
      const threshold = similarityThreshold();
      const products = hits
        .filter((hit) => hit.similarity >= threshold)
        .map((hit) => ({ ...hit, similarity: Math.round(hit.similarity * 1000) / 1000 }));
      if (products.length === 0) {
        const text = "No product description is close enough to this need. Tell the user the catalog does not seem to have anything for it; do not invent a product.";
        return { content: [{ type: "text" as const, text }], structuredContent: { abstained: true, products: [] } };
      }
      const text = products.map((p) => `- ${p.name} (${p.category}, $${p.list_price.toFixed(2)}): ${p.description} [similarity ${p.similarity}]`).join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { abstained: false, products } };
    }),
  );
}
