import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import {
  listNewestNoteSummaries,
  loadNote,
  NOTE_URI_TEMPLATE,
  noteIdSchema,
  noteUri,
} from "../notes";

// The SDK does not pass a resources/list cursor to a template's list callback,
// so the list is capped. Older notes can still be read by their URI.
export const MAX_LISTED_NOTES = 100;

const MIME_TYPE = "text/plain";

// A resource read has no isError result like a tool, so a KV failure becomes a
// JSON-RPC error. The real error goes to the logs, not to the client.
async function withResourceErrors<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    console.error(`notes: could not ${action}`, error);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Could not ${action}: the notes store is temporarily unavailable. Try again in a moment.`,
    );
  }
}

export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      // Answers resources/list with one entry per note.
      list: () =>
        withResourceErrors("list the notes", async () => {
          const notes = await listNewestNoteSummaries(MAX_LISTED_NOTES);
          return {
            resources: notes.map((note) => ({
              uri: noteUri(note.id),
              name: note.title,
              // Set per note, or the template's title would label every entry.
              title: note.title,
              description: `Note saved ${note.createdAt}`,
              mimeType: MIME_TYPE,
            })),
          };
        }),
    }),
    {
      title: "Saved note",
      description: "The text of one saved note.",
      mimeType: MIME_TYPE,
    },
    async (uri, variables) => {
      const id = noteIdSchema.safeParse(variables.id);
      if (!id.success) throw new ResourceNotFoundError(uri.href);

      const note = await withResourceErrors("read the note", () => loadNote(id.data));
      if (note === null) throw new ResourceNotFoundError(uri.href);

      return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: note.body }] };
    },
  );
}
