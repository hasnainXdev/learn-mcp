import { env } from "cloudflare:workers";
import { z } from "zod";
import { getIdentity, type HasAuthInfo, type Identity } from "./identity";
import { toolError } from "./tool-errors";

// Shared by the notes tools and resources: the schemas, the key format and the KV reads.
// Notes live in the NOTES Workers KV namespace, never in the Worker's memory.
//
// Every note belongs to one person in one company, and that is part of its key:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// This file is the only place that builds a key. Every function below takes the
// owner and builds the key from it, so a note can only be reached by the person
// it belongs to. The owner always comes from the verified token (see
// identity.ts), never from a tool argument.

// Whose notes these are.
export type NoteOwner = Pick<Identity, "orgId" | "userId">;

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

// Company and user ids are made by Better Auth: letters, digits, "-" and "_".
// Checking them here means an id can never contain a ":" and so can never
// make one person's prefix reach into another's.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Every key of one person's notes starts with this, and listing uses it as the prefix.
function prefixFor(owner: NoteOwner): string {
  if (!SAFE_ID.test(owner.orgId) || !SAFE_ID.test(owner.userId)) {
    throw new Error("Refusing to build a notes key from an unexpected company or user id.");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

const keyFor = (owner: NoteOwner, id: string) => `${prefixFor(owner)}${id}`;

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

export async function saveNote(owner: NoteOwner, title: string, body: string): Promise<Note> {
  const note: Note = {
    id: newNoteId(),
    title,
    body,
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = { title, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

// Returns null when this person has no such note. Someone else's note id gives
// null too: it is looked up under this person's prefix, where it does not exist.
export async function loadNote(owner: NoteOwner, id: string): Promise<Note | null> {
  // The stored value is JSON this module wrote, so parse it back as a Note.
  return env.NOTES.get<Note>(keyFor(owner, id), "json");
}

export async function listNoteSummaries(
  owner: NoteOwner,
  limit: number,
  cursor: string | undefined,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  // Only this person's prefix is listed, so only their notes come back.
  const prefix = prefixFor(owner);
  const page = await env.NOTES.list<NoteMetadata>({
    prefix,
    limit,
    ...(cursor ? { cursor } : {}),
  });
  const notes = page.keys.map((key) => ({
    id: key.name.slice(prefix.length),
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
export async function listNewestNoteSummaries(
  owner: NoteOwner,
  max: number,
): Promise<NoteSummary[]> {
  let newest: NoteSummary[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_KV_PAGES; page++) {
    const result = await listNoteSummaries(owner, KV_PAGE_SIZE, cursor);
    newest = [...newest, ...result.notes].slice(-max);
    cursor = result.nextCursor;
    if (!cursor) return newest.reverse();
  }
  // Stop rather than make unbounded KV calls in one request.
  console.warn(`notes: more than ${MAX_KV_PAGES} KV pages, so the newest notes may be missing`);
  return newest.reverse();
}

export async function removeNote(owner: NoteOwner, id: string): Promise<void> {
  await env.NOTES.delete(keyFor(owner, id));
}

// One recoverable error for "no such note", shared by get_note and delete_note.
export function noteNotFound(id: string) {
  return toolError(`No note with id "${id}". Use list_notes to see the ids that exist.`);
}

// Wraps a notes tool handler. It does two jobs:
//
// 1. It finds out who is calling (getIdentity) and hands the handler that
//    person as `owner`, so a handler cannot forget to scope its reads and
//    writes. This happens before the try block: a request with no verified
//    identity is a bug in the server and must not look like a KV outage.
// 2. It turns a failure in KV (an outage, a rate limit) into a clear tool
//    error. The real error goes to the Worker's logs, not to the model,
//    because it can contain internal details.
export function withStorageErrors<Args, Ctx extends HasAuthInfo, Result>(
  action: string,
  handler: (args: Args, owner: NoteOwner) => Promise<Result>,
  advice = "Try again in a moment.",
) {
  return async (args: Args, ctx: Ctx): Promise<Result | ReturnType<typeof toolError>> => {
    const { orgId, userId } = getIdentity(ctx);
    try {
      return await handler(args, { orgId, userId });
    } catch (error) {
      console.error(`notes: could not ${action}`, error);
      return toolError(`Could not ${action}: the notes store is temporarily unavailable. ${advice}`);
    }
  };
}
