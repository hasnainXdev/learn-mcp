import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withDatabaseErrors } from "../db";
import { checkWriteLimit, userState } from "../state/user-object";

const inputSchema = z.object({}).strict();
const outputSchema = z.object({ cleared: z.boolean().describe("True if there was a draft to clear.") });

export function registerClearDraftTool(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Throw away my draft order",
      description:
        "Throw away the signed-in user's own draft order (see add_to_draft) so they can start again. Use it only when the user asks to cancel or start over: the draft's lines are lost. It never touches orders that were already saved. Safe to repeat: clearing an empty draft says there was nothing to clear. It counts towards the limit of 20 write calls per minute.",
      inputSchema,
      outputSchema,
      // It discards the user's draft, so it is destructive; clearing twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withDatabaseErrors("clear the draft", async (_args, caller) => {
      const limited = await checkWriteLimit(caller);
      if (limited) return limited;
      const cleared = await userState(caller).clear();
      return {
        content: [{ type: "text" as const, text: cleared ? "Your draft order was thrown away." : "You had no draft order, so there was nothing to clear." }],
        structuredContent: { cleared },
      };
    }),
  );
}
