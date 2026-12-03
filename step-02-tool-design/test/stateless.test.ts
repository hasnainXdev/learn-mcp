import { describe, expect, it } from "vitest";
import { callTool, createNote, LANES, type Note } from "./helpers";

describe("stateless MCP server", () => {
  it.each(LANES)(
    "saves 20 concurrent notes and reads each back with its own content (%s clients)",
    async (lane) => {
      // Fixed-width names, so no name is a substring of another.
      const names = Array.from(
        { length: 20 },
        (_, i) => `${lane}-tester-${String(i + 1).padStart(2, "0")}`,
      );

      // All 20 create_note requests are in flight at the same time.
      const created = await Promise.all(
        names.map((name) => createNote(lane, `Title of ${name}`, `Body written by ${name}`)),
      );
      expect(new Set(created.map((note) => note.id)).size).toBe(20);

      // Each request ran on its own copy of the server, so the only way these
      // reads can find the notes is that they were stored in KV.
      const replies = await Promise.all(
        created.map((note) => callTool(lane, "get_note", { id: note.id })),
      );

      replies.forEach((reply, i) => {
        const name = names[i];
        expect(reply.error).toBeUndefined();
        expect(reply.result?.isError).not.toBe(true);

        const note = reply.result?.structuredContent as unknown as Note;
        expect(note.id).toBe(created[i].id);
        expect(note.title).toBe(`Title of ${name}`);
        expect(note.body).toBe(`Body written by ${name}`);
        // Another name in this note means state leaked between requests.
        for (const other of names.filter((n) => n !== name)) {
          expect(note.body).not.toContain(other);
        }
      });
    },
  );
});
