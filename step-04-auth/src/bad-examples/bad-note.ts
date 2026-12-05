import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ============================================================================
// DELIBERATELY BADLY DESIGNED. A teaching example, not part of the server.
//
// This is a bad version of create_note (src/tools/create-note.ts). Nothing
// imports this file, so it is never registered and never deployed. To try it,
// see COMPARISON.md. Do not copy this style.
//
// What is wrong with it, on purpose:
//   1. Vague name: "note" says nothing about saving, and would sit beside
//      list_notes, get_note and delete_note with no way to tell them apart.
//   2. No description: the model has nothing to read before choosing it.
//   3. Loose schema: no limits, no descriptions, and two cryptic fields. The
//      model must guess what "text" and "t" mean.
//   4. No annotations: the host assumes the tool could be destructive.
//   5. No output schema, and the result is a bare "ok" with no id, so the
//      model can never read or delete the note it just made.
//   6. Throws on bad input instead of explaining what to fix.
// ============================================================================

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    "note",
    {
      inputSchema: z.object({
        text: z.string(),
        t: z.string().optional(),
      }),
    },
    async ({ text, t }) => {
      if (!text) throw new Error("bad input");

      // A different key prefix, so this can never mix with the real notes.
      await env.NOTES.put(`bad-note:${Date.now()}`, JSON.stringify({ text, t }));

      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
