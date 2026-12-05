import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  loadNote,
  noteIdSchema,
  noteNotFound,
  type OnNotesChanged,
  removeNote,
  withStorageErrors,
} from "../notes";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  id: z.string().describe("Id of the note that was deleted."),
  title: z.string().describe("Title of the note that was deleted."),
  deleted: z.literal(true).describe("Always true when the call succeeds."),
});

export function registerDeleteNoteTool(server: McpServer, onNotesChanged: OnNotesChanged): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete or remove a note",
      description:
        "Permanently delete one note by its id. This cannot be undone. Use it only when the user clearly asks to delete a specific note; if the id is unknown, call list_notes first and confirm which note they mean. It deletes one note per call and never edits notes.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // Removes data for good, so hosts should ask the user first.
        destructiveHint: true,
        // Deleting the same id again leaves the same end state: no such note.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    withStorageErrors("delete the note", async ({ id }, owner) => {
      const note = await loadNote(owner, id);
      if (note === null) return noteNotFound(id);

      await removeNote(owner, id);
      onNotesChanged();

      return {
        content: [{ type: "text" as const, text: `Deleted note "${note.title}" (${id}).` }],
        structuredContent: { id, title: note.title, deleted: true as const },
      };
    }),
  );
}
