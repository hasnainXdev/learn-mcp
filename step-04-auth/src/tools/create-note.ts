import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  noteBodySchema,
  noteSchema,
  noteTitleSchema,
  type OnNotesChanged,
  saveNote,
  withStorageErrors,
} from "../notes";

const inputSchema = z.object({
  title: noteTitleSchema,
  body: noteBodySchema,
});

export function registerCreateNoteTool(server: McpServer, onNotesChanged: OnNotesChanged): void {
  server.registerTool(
    "create_note",
    {
      title: "Save a note",
      description:
        "Save a new note with a title and text, and return its id. Use it when the user asks to save, remember or write something down. Every call creates a new note, even with the same title; it never edits an existing one. It may take up to a minute for the note to show in list_notes, but get_note with the returned id works straight away.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        // Adds a note; never overwrites or removes anything.
        destructiveHint: false,
        // Calling twice creates two notes, so a retry is not safe.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    withStorageErrors(
      "save the note",
      async ({ title, body }, owner) => {
        const note = await saveNote(owner, title, body);
        onNotesChanged();

        return {
          content: [
            { type: "text" as const, text: `Saved note "${note.title}" with id ${note.id}.` },
          ],
          structuredContent: note,
        };
      },
      // A failed save may still have gone through, and each call makes a new note.
      "The note may not have been saved. Wait a moment and check list_notes before trying again, so the note is not saved twice.",
    ),
  );
}
