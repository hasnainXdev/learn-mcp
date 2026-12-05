import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { loadNote, noteIdSchema, noteNotFound, noteSchema, withStorageErrors } from "../notes";

const inputSchema = z.object({ id: noteIdSchema });

export function registerGetNoteTool(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Open and read a note",
      description:
        "Read one note's full text by its id. Use it when the user wants to see what a note says. If you only know a title or nothing at all, call list_notes first to find the id. It changes nothing.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withStorageErrors("read the note", async ({ id }, owner) => {
      const note = await loadNote(owner, id);
      if (note === null) return noteNotFound(id);

      return {
        content: [
          { type: "text" as const, text: `${note.title} (${note.createdAt})\n\n${note.body}` },
        ],
        structuredContent: note,
      };
    }),
  );
}
