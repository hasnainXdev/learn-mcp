import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { callTool, createNote, rpc } from "./helpers";

const lane = "modern";

interface ListedNote {
  id: string;
  title: string;
}

describe("notes tools", () => {
  it("lists exactly the five tools with the right annotations", async () => {
    const reply = await rpc(lane, "tools/list", {});
    const tools = (reply.result as unknown as {
      tools: { name: string; annotations: Record<string, boolean>; outputSchema?: object }[];
    }).tools;

    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_notes.annotations.readOnlyHint).toBe(true);
    expect(byName.list_company_members.annotations.readOnlyHint).toBe(true);
    expect(byName.get_note.annotations.readOnlyHint).toBe(true);
    expect(byName.create_note.annotations.readOnlyHint).toBe(false);
    expect(byName.create_note.annotations.destructiveHint).toBe(false);
    expect(byName.delete_note.annotations.destructiveHint).toBe(true);
    // Every tool describes its result, so clients can validate structured content.
    for (const tool of tools) expect(tool.outputSchema).toBeDefined();
  });

  it("tells every kind of client what the server is for", async () => {
    // Older clients ask with initialize; 2026-07-28 clients ask with server/discover.
    const legacy = await rpc("legacy", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "0.0.0" },
    });
    const modern = await rpc("modern", "server/discover", {});

    for (const reply of [legacy, modern]) {
      const result = reply.result as unknown as { instructions?: string };
      // The words a user says ("notes", "wrote down") are what link a chat
      // request to this server when no tool is named.
      expect(result.instructions).toContain("notes");
      expect(result.instructions).toContain("wrote down");
    }
    expect(JSON.stringify(legacy.result)).toContain('"title":"My Notes"');
  });

  it("creates, lists, reads and deletes a note", async () => {
    const note = await createNote(lane, "Groceries", "Rice, lentils, tea");

    const listed = await callTool(lane, "list_notes", {});
    const notes = listed.result?.structuredContent?.notes as ListedNote[];
    expect(notes.find((n) => n.id === note.id)?.title).toBe("Groceries");
    // The list leaves out the body to stay small.
    expect(notes.find((n) => n.id === note.id)).not.toHaveProperty("body");

    const read = await callTool(lane, "get_note", { id: note.id });
    expect(read.result?.structuredContent?.body).toBe("Rice, lentils, tea");
    expect(read.result?.content?.[0]?.text).toContain("Rice, lentils, tea");

    const deleted = await callTool(lane, "delete_note", { id: note.id });
    expect(deleted.result?.structuredContent).toEqual({
      id: note.id,
      title: "Groceries",
      deleted: true,
    });

    const after = await callTool(lane, "get_note", { id: note.id });
    expect(after.result?.isError).toBe(true);
  });

  it("returns a recoverable error that points to list_notes when a note is missing", async () => {
    const missing = "0000000000000-deadbeef";
    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(lane, tool, { id: missing });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content?.[0]?.text).toContain("list_notes");
    }
  });

  it("pages through notes with limit and nextCursor", async () => {
    for (const n of [1, 2, 3]) await createNote(lane, `Paging ${n}`, "x");

    const first = await callTool(lane, "list_notes", { limit: 2 });
    expect((first.result?.structuredContent?.notes as ListedNote[]).length).toBe(2);
    const cursor = first.result?.structuredContent?.nextCursor as string;
    expect(cursor).toEqual(expect.any(String));

    const second = await callTool(lane, "list_notes", { limit: 2, cursor });
    expect((second.result?.structuredContent?.notes as ListedNote[]).length).toBeGreaterThan(0);
  });

  it("explains what is wrong with invalid input, as a tool error and not a thrown one", async () => {
    // [tool, arguments, what the message must mention so the model can fix the call]
    const cases: [string, Record<string, unknown>, string[]][] = [
      ["create_note", { title: "x".repeat(101), body: "ok" }, ["title", "100"]],
      ["create_note", { title: "   ", body: "ok" }, ["title", "empty"]],
      ["create_note", { title: "No body" }, ["body"]],
      ["create_note", { title: "ok", body: "y".repeat(5001) }, ["body", "5000"]],
      ["get_note", { id: "not-an-id" }, ["id", "list_notes"]],
      ["get_note", {}, ["id"]],
      ["delete_note", { id: "not-an-id" }, ["id", "list_notes"]],
      ["list_notes", { limit: 0 }, ["limit", "1 to 50"]],
      ["list_notes", { limit: 500 }, ["limit", "1 to 50"]],
    ];

    for (const [tool, args, mentions] of cases) {
      const reply = await callTool(lane, tool, args);
      // A JSON-RPC error would be a failed call; the model should get a tool result.
      expect(reply.error, `${tool} ${JSON.stringify(args).slice(0, 40)}`).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      const text = reply.result?.content?.[0]?.text ?? "";
      for (const word of mentions) expect(text).toContain(word);
    }
  });

  it("does not report an unknown cursor as an empty store", async () => {
    await createNote(lane, "Still here", "x");
    const reply = await callTool(lane, "list_notes", { cursor: "garbage" });

    expect(reply.result?.isError).not.toBe(true);
    const text = reply.result?.content?.[0]?.text ?? "";
    expect(text).toContain("without a cursor");
    expect(text).not.toBe("No notes found.");
  });

  it("turns a KV failure into a clear tool error that hides the internal message", async () => {
    const secret = "KV PUT failed: 503 internal-host-7f3a";
    const spy = vi.spyOn(env.NOTES, "put").mockRejectedValueOnce(new Error(secret));
    try {
      const reply = await callTool(lane, "create_note", { title: "Fails", body: "x" });

      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      const text = reply.result?.content?.[0]?.text ?? "";
      expect(text).toContain("temporarily unavailable");
      // Tells the model how to avoid a duplicate before retrying.
      expect(text).toContain("list_notes");
      expect(text).not.toContain("internal-host-7f3a");
    } finally {
      spy.mockRestore();
    }
  });
});
