import type { McpServer } from "@modelcontextprotocol/server";
import { z, ok, withDatabaseErrors } from "./common";
import { listMyCompanies } from "../members";

export function registerListMyCompaniesTool(server: McpServer): void {
  server.registerTool("list_my_companies", {
    title: "List my companies",
    description: "List companies the signed-in user belongs to and their role in each. Read-only.",
    annotations: { readOnlyHint: true },
    inputSchema: z.object({}),
    outputSchema: z.object({ companies: z.array(z.object({ id: z.string(), name: z.string(), role: z.string() })) }),
  }, withDatabaseErrors("list companies", async (_args, caller) => {
    const companies = await listMyCompanies({ userId: caller.userId });
    return ok({ companies });
  }));
}
