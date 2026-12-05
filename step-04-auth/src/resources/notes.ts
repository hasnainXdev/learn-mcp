import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { getIdentity } from "../identity";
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
      // Answers resources/list with one entry per note of the caller's. The
      // caller comes from the verified token, outside the error wrapper so a
      // missing identity is not reported as a KV outage.
      list: (ctx) => {
        const { orgId, userId } = getIdentity(ctx);
        return withResourceErrors("list the notes", async () => {
          const notes = await listNewestNoteSummaries({ orgId, userId }, MAX_LISTED_NOTES);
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
        });
      },
    }),
    {
      title: "Saved note",
      description: "The text of one saved note.",
      mimeType: MIME_TYPE,
      // What a person gets depends on who they are, so it may only be cached
      // by that person's own client, and not at all without a revalidation.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables, ctx) => {
      const { orgId, userId } = getIdentity(ctx);
      const id = noteIdSchema.safeParse(variables.id);
      if (!id.success) throw new ResourceNotFoundError(uri.href);

      // Someone else's note is looked up under this person's prefix, where it
      // does not exist, so it is reported as not found, like any missing note.
      const note = await withResourceErrors("read the note", () =>
        loadNote({ orgId, userId }, id.data),
      );
      if (note === null) throw new ResourceNotFoundError(uri.href);

      return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: note.body }] };
    },
  );
}
