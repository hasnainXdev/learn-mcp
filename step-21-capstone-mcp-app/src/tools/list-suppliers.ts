import type { McpServer } from "@modelcontextprotocol/server";
import { z, withDatabaseErrors, forTenant, ok } from "./common";

const outputSchema = z.object({
  suppliers: z.array(z.object({
    id: z.string(), name: z.string(), email: z.string(), lead_time_days: z.number(), payment_terms: z.string(), notes: z.string(),
  })),
});

export function registerListSuppliersTool(server: McpServer): void {
  server.registerTool("list_suppliers", {
    title: "List suppliers",
    description: "List suppliers for the signed-in company, including lead times and terms summary. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(50) }),
    outputSchema,
  }, withDatabaseErrors("list suppliers", async (args, _caller, ctx) => {
    return forTenant(ctx as never, async (client, caller) => {
      const { rows } = await client.query(
        `SELECT id, name, email, lead_time_days, payment_terms, notes FROM suppliers WHERE org_id=$1 ORDER BY name LIMIT $2`,
        [caller.orgId, args.limit],
      );
      return ok({ suppliers: rows }, `${rows.length} suppliers.`);
    });
  }));
}
