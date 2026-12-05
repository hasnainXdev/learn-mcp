import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { saveNote } from "../src/notes";
import { accessToken, addMember, createUser, type TestUser } from "./auth-helpers";
import { callTool, rpc, type Note, type Send } from "./helpers";

// Every note belongs to one person in one company. These tests act as several
// different people against the real Worker, each with their own access token,
// and check that nobody can read, list or delete a note that is not theirs.

// Requests as one person, connected to one company.
function sendAs(who: { userId: string; orgId: string }): Send {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(who)}`);
    return exports.default.fetch(url, { ...init, headers });
  };
}

const lane = "modern";

async function createNoteAs(who: TestUser, title: string) {
  const reply = await callTool(lane, "create_note", { title, body: `${title} text` }, sendAs(who));
  expect(reply.result?.isError).not.toBe(true);
  return reply.result?.structuredContent as unknown as Note;
}

const listedIds = async (who: TestUser): Promise<string[]> => {
  const reply = await callTool(lane, "list_notes", { limit: 50 }, sendAs(who));
  const { notes } = reply.result?.structuredContent as unknown as { notes: { id: string }[] };
  return notes.map((n) => n.id);
};

describe("one person's notes are invisible to everyone else", () => {
  it("keeps a note under company, user and note id in KV", async () => {
    const alice = await createUser();
    const note = await createNoteAs(alice, "Where it lives");

    const key = `org:${alice.orgId}:user:${alice.userId}:note:${note.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
    // Nothing is stored under the old, unscoped key.
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
  });

  it("does not let a person in another company read, list or delete a note", async () => {
    const alice = await createUser();
    const bob = await createUser(); // a different person in a different company
    const note = await createNoteAs(alice, "Alice's secret");

    // Reading it with its real id: it simply does not exist for Bob.
    const read = await callTool(lane, "get_note", { id: note.id }, sendAs(bob));
    expect(read.result?.isError).toBe(true);
    expect(read.result?.content?.[0]?.text).toContain("No note with id");
    expect(JSON.stringify(read)).not.toContain("Alice's secret");

    // It is not in his list, and Alice's own list still has it.
    expect(await listedIds(bob)).not.toContain(note.id);
    expect(await listedIds(alice)).toContain(note.id);

    // Deleting it does nothing, and the note is still there.
    const deleted = await callTool(lane, "delete_note", { id: note.id }, sendAs(bob));
    expect(deleted.result?.isError).toBe(true);
    expect(await listedIds(alice)).toContain(note.id);
  });

  it("keeps notes apart between two people in the same company", async () => {
    const admin = await createUser();
    const colleague = await createUser();
    await addMember(admin.orgId, colleague.userId, "member");
    const colleagueHere = { userId: colleague.userId, orgId: admin.orgId };
    const note = await createNoteAs(admin, "Admin only");

    const read = await callTool(lane, "get_note", { id: note.id }, sendAs(colleagueHere));
    expect(read.result?.isError).toBe(true);
    expect(await listedIds(colleagueHere as TestUser)).not.toContain(note.id);
  });

  it("keeps a person's notes apart between their own companies", async () => {
    const person = await createUser(); // admin of their personal company
    const other = await createUser();
    await addMember(other.orgId, person.userId, "member");
    const inPersonal = { userId: person.userId, orgId: person.orgId };
    const inOther = { userId: person.userId, orgId: other.orgId };

    // The same person, connected to a different company, sees a different set.
    const note = await createNoteAs(inPersonal as TestUser, "Personal only");
    expect(await listedIds(inPersonal as TestUser)).toContain(note.id);
    expect(await listedIds(inOther as TestUser)).not.toContain(note.id);
    const read = await callTool(lane, "get_note", { id: note.id }, sendAs(inOther));
    expect(read.result?.isError).toBe(true);
  });

  it("does not expose another person's note through resources", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const note = await createNoteAs(alice, "Resource secret");
    const uri = `note://${note.id}`;

    const aliceRead = await rpc(lane, "resources/read", { uri }, uri, sendAs(alice));
    expect(aliceRead.error).toBeUndefined();

    const bobRead = await rpc(lane, "resources/read", { uri }, uri, sendAs(bob));
    expect(bobRead.error).toBeDefined();
    expect(JSON.stringify(bobRead)).not.toContain("Resource secret");

    const bobList = await rpc(lane, "resources/list", {}, undefined, sendAs(bob));
    expect(JSON.stringify(bobList)).not.toContain(note.id);
  });

  it("refuses to build a key from an id that could reach into someone else's prefix", async () => {
    const owner = { orgId: "org1", userId: "user1" };
    for (const bad of [
      { ...owner, userId: "user1:note:x" },
      { ...owner, orgId: "org1:user:user2" },
      { ...owner, userId: "" },
    ]) {
      await expect(saveNote(bad, "t", "b")).rejects.toThrow(/unexpected company or user id/);
    }
  });
});
