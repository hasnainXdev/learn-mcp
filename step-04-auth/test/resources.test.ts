import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server";
import {
  callTool,
  createNote,
  defaultAuthInfo,
  defaultNotePrefix,
  LANES,
  type Lane,
  listenForResourceChanges,
  type Note,
  rpc,
  type Send,
} from "./helpers";

interface ListedResource {
  uri: string;
  name: string;
  title?: string;
  mimeType?: string;
}

async function listResources(lane: Lane): Promise<ListedResource[]> {
  const reply = await rpc(lane, "resources/list", {});
  expect(reply.error).toBeUndefined();
  return (reply.result as unknown as { resources: ListedResource[] }).resources;
}

const readResource = (lane: Lane, uri: string) => rpc(lane, "resources/read", { uri }, uri);

describe("note resources", () => {
  it.each(LANES)("lists a note and reads its text (%s clients)", async (lane) => {
    const note = await createNote(lane, `Account ${lane}`, "Call back on Friday");
    const uri = `note://${note.id}`;

    const listed = (await listResources(lane)).find((r) => r.uri === uri);
    expect(listed).toMatchObject({
      name: note.title,
      title: note.title,
      mimeType: "text/plain",
    });

    const read = await readResource(lane, uri);
    expect(read.error).toBeUndefined();
    expect((read.result as unknown as { contents: object[] }).contents).toEqual([
      { uri, mimeType: "text/plain", text: "Call back on Friday" },
    ]);
  });

  it("advertises the note://{id} template", async () => {
    const reply = await rpc("modern", "resources/templates/list", {});
    const { resourceTemplates } = reply.result as unknown as {
      resourceTemplates: { uriTemplate: string }[];
    };
    expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual(["note://{id}"]);
  });

  it.each(["note://0000000000000-deadbeef", "note://not-an-id"])(
    "answers resource not found for %s",
    async (uri) => {
      const reply = await readResource("modern", uri);
      expect(reply.error?.code).toBe(-32602);
    },
  );

  it("hides the internal message when KV fails", async () => {
    const spy = vi.spyOn(env.NOTES, "list").mockRejectedValueOnce(new Error("internal-host-7f3a"));
    try {
      const reply = await rpc("modern", "resources/list", {});
      expect(reply.error?.code).toBe(-32603);
      expect(reply.error?.message).toContain("temporarily unavailable");
      expect(JSON.stringify(reply)).not.toContain("internal-host-7f3a");
    } finally {
      spy.mockRestore();
    }
  });

  it("lists only the newest 100 notes, while older ones stay readable", async () => {
    // Ids that start with a tiny timestamp are older than any real note.
    const oldId = (n: number) => `${String(n).padStart(13, "0")}-aaaaaaaa`;
    // Written straight to KV, under the test user's own prefix.
    const prefix = await defaultNotePrefix();
    for (let n = 1; n <= 100; n++) {
      const note = { id: oldId(n), title: `Old ${n}`, body: "old", createdAt: "1970-01-01T00:00:00.000Z" };
      await env.NOTES.put(`${prefix}${note.id}`, JSON.stringify(note), {
        metadata: { title: note.title, createdAt: note.createdAt },
      });
    }
    const newest = await createNote("modern", "Newest", "new");

    const uris = (await listResources("modern")).map((r) => r.uri);
    expect(uris).toHaveLength(100);
    expect(uris).toContain(`note://${newest.id}`);
    expect(uris).not.toContain(`note://${oldId(1)}`);

    const read = await readResource("modern", `note://${oldId(1)}`);
    expect(read.error).toBeUndefined();

    for (let n = 1; n <= 100; n++) await env.NOTES.delete(`${prefix}${oldId(n)}`);
  });

  // The test runner turns off a Workers feature (it adds the compatibility flag
  // no_handle_cross_request_promise_resolution), so here one request to the
  // Worker cannot write to a stream that another request opened. This test calls
  // its own handler directly, so the listener and the tool calls share one
  // context. Check the deployed wiring in src/index.ts with `npm run dev` and curl.
  it("tells an open listener when a note is created or deleted", async () => {
    const handler = createMcpHandler(() => createServer(announce));
    function announce(): void {
      handler.notify.resourcesChanged();
    }
    // Calls the handler directly, so it is given the caller itself, as the
    // protection in front of /mcp would.
    const authInfo = await defaultAuthInfo();
    const send: Send = (url, init) => handler.fetch(new Request(url, init), { authInfo });

    const stream = await listenForResourceChanges(send);
    try {
      expect((await stream.next()).method).toBe("notifications/subscriptions/acknowledged");

      const created = await callTool("modern", "create_note", { title: "Watched", body: "x" }, send);
      expect((await stream.next()).method).toBe("notifications/resources/list_changed");

      const { id } = created.result?.structuredContent as unknown as Note;
      await callTool("modern", "delete_note", { id }, send);
      expect((await stream.next()).method).toBe("notifications/resources/list_changed");
    } finally {
      await stream.close();
    }
  });
});
