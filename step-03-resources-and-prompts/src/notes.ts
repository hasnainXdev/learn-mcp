import { env } from "cloudflare:workers";
import { z } from "zod";

// Shared by the notes tools and resources: the schemas, the key format and the KV reads.
// Notes live in the NOTES Workers KV namespace, never in the Worker's memory.

const KEY_PREFIX = "note:";

// Time-sortable id: 13 digits of milliseconds, a dash and 8 random hex
// characters. KV lists keys alphabetically, so notes come back oldest first.
const ID_PATTERN = /^\d{13}-[0-9a-f]{8}$/;

// The messages below are what the model reads when its input is rejected, so
// each one says what is wrong and what to do next.
export const noteIdSchema = z
  .string()
  .regex(
    ID_PATTERN,
    "id is not a note id. A note id looks like '1764763200000-3f9a1c2e' (13 digits, a dash, 8 hex characters). Call list_notes to find the right id.",
  )
  .describe(
    "Id of the note, as returned by create_note or list_notes, for example '1764763200000-3f9a1c2e'.",
  );

export const noteTitleSchema = z
  .string()
  .trim()
  .min(1, "title is empty. Give the note a short title, 1 to 100 characters.")
  .max(100, "title is too long. Shorten it to 100 characters or fewer.")
  .describe("Short title for the note, 1 to 100 characters.");

export const noteBodySchema = z
  .string()
  .trim()
  .min(1, "body is empty. Write the note text, 1 to 5000 characters.")
  .max(
    5000,
    "body is too long (limit 5000 characters). Shorten it, or split it across several notes.",
  )
  .describe("The note text, 1 to 5000 characters.");

// What list_notes returns for each note: no body, to keep the list small.
export const noteSummarySchema = z.object({
  id: z.string().describe("Note id. Pass it to get_note or delete_note."),
  title: z.string().describe("The note's title."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 string."),
});

export const noteSchema = noteSummarySchema.extend({
  body: z.string().describe("The full note text."),
});

export type Note = z.infer<typeof noteSchema>;
type NoteSummary = z.infer<typeof noteSummarySchema>;

// Small enough for KV metadata (1 KB limit), so listing needs no read per note.
interface NoteMetadata {
  title: string;
  createdAt: string;
}

const keyFor = (id: string) => `${KEY_PREFIX}${id}`;

// Each note is also a resource. The template covers every note's address.
export const NOTE_URI_TEMPLATE = "note://{id}";
export const noteUri = (id: string) => `note://${id}`;

// Called after a note is created or deleted, so open listeners can be told.
export type OnNotesChanged = () => void;

// Read the clock and randomness here, inside a function, never at module scope.
function newNoteId(): string {
  const millis = String(Date.now()).padStart(13, "0");
  return `${millis}-${crypto.randomUUID().slice(0, 8)}`;
}

export async function saveNote(title: string, body: string): Promise<Note> {
  const note: Note = {
    id: newNoteId(),
    title,
    body,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = { title, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

// Returns null when no such note exists.
export async function loadNote(id: string): Promise<Note | null> {
  // The stored value is JSON this module wrote, so parse it back as a Note.
  return env.NOTES.get<Note>(keyFor(id), "json");
}

export async function listNoteSummaries(
  limit: number,
  cursor: string | undefined,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await env.NOTES.list<NoteMetadata>({
    prefix: KEY_PREFIX,
    limit,
    ...(cursor ? { cursor } : {}),
  });
  const notes = page.keys.map((key) => ({
    id: key.name.slice(KEY_PREFIX.length),
    title: key.metadata?.title ?? "(untitled)",
    createdAt: key.metadata?.createdAt ?? "",
  }));
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

// KV returns at most 1000 keys per page, oldest first.
const KV_PAGE_SIZE = 1000;
const MAX_KV_PAGES = 10;

// The newest notes first, at most `max` of them. KV cannot list backwards, so
// this walks the pages and keeps only the tail.
export async function listNewestNoteSummaries(max: number): Promise<NoteSummary[]> {
  let newest: NoteSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_KV_PAGES; page++) {
    const result = await listNoteSummaries(KV_PAGE_SIZE, cursor);
    newest = [...newest, ...result.notes].slice(-max);
    cursor = result.nextCursor;
    if (!cursor) return newest.reverse();
  }
  // Stop rather than make unbounded KV calls in one request.
  console.warn(`notes: more than ${MAX_KV_PAGES} KV pages, so the newest notes may be missing`);
  return newest.reverse();
}

export async function removeNote(id: string): Promise<void> {
  await env.NOTES.delete(keyFor(id));
}

// Every error a tool returns has this shape: isError plus one text message
// that says what went wrong and what to try next. Tools return it instead of
// throwing, so the model can recover rather than see a failed call.
function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// One recoverable error for "no such note", shared by get_note and delete_note.
export function noteNotFound(id: string) {
  return toolError(`No note with id "${id}". Use list_notes to see the ids that exist.`);
}

// Wraps a tool handler so a failure in KV (an outage, a rate limit) becomes a
// clear tool error. The real error goes to the Worker's logs, not to the model,
// because it can contain internal details.
export function withStorageErrors<Args, Result>(
  action: string,
  handler: (args: Args) => Promise<Result>,
  advice = "Try again in a moment.",
) {
  return async (args: Args): Promise<Result | ReturnType<typeof toolError>> => {
    try {
      return await handler(args);
    } catch (error) {
      console.error(`notes: could not ${action}`, error);
      return toolError(`Could not ${action}: the notes store is temporarily unavailable. ${advice}`);
    }
  };
}
