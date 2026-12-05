import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listNoteSummaries, noteSummarySchema, withStorageErrors } from "../notes";

const inputSchema = z.object({
  limit: z
    .number()
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit is too small. Use a whole number from 1 to 50.")
    .max(50, "limit is too large. Use a whole number from 1 to 50, and page with cursor for more.")
    .default(20)
    .describe("Maximum number of notes to return, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1000)
    .optional()
    .describe(
      "The nextCursor from a previous list_notes result, to get the next page. Omit it for the first page.",
    ),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("Notes on this page, oldest first."),
  nextCursor: z
    .string()
    .optional()
    .describe("Present only when more notes exist. Pass it as cursor to get the next page."),
});

export function registerListNotesTool(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "Show all my saved notes",
      description:
        "List saved notes, oldest first, with each note's id, title and creation time. Use it to browse notes or to find the id of a note. It does not return note text: call get_note with an id to read one. A note created in the last minute may not appear yet.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withStorageErrors("list the notes", async ({ limit, cursor }, owner) => {
      const { notes, nextCursor } = await listNoteSummaries(owner, limit, cursor);

      const lines = notes.map((n) => `- ${n.id}: ${n.title}`);
      let summary: string;
      if (notes.length > 0) {
        summary = `${notes.length} note${notes.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
      } else if (cursor) {
        // KV answers an unknown or outdated cursor with an empty page. Saying
        // "no notes" would be wrong, because notes may still exist.
        summary =
          "No notes came back for that cursor. It may be invalid or out of date, so this does not mean there are no notes. Call list_notes without a cursor to start from the first page.";
      } else {
        summary = "No notes found. Use create_note to save one.";
      }
      const more = nextCursor
        ? "\nMore notes exist: call list_notes again with the nextCursor value as cursor."
        : "";

      return {
        content: [{ type: "text" as const, text: summary + more }],
        structuredContent: { notes, ...(nextCursor ? { nextCursor } : {}) },
      };
    }),
  );
}
