import { exports } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { expect } from "vitest";
import type { Identity } from "../src/identity";
import { accessToken, createUser, type TestUser } from "./auth-helpers";

const PROTOCOL_VERSION = "2026-07-28";

// createMcpHandler serves two kinds of client, and each goes through its own
// code path, so the tests run against both:
// - "modern": protocol 2026-07-28, no handshake, with the protocol version and
//   client details on every request.
// - "legacy": an older client (the MCP Inspector, for example) that sends a
//   plain tools/call with none of those headers or _meta fields. The handler
//   connects the McpServer to a fresh transport for these requests, so a server
//   shared between requests fails here even though it passes the modern lane.
export type Lane = "modern" | "legacy";
export const LANES: Lane[] = ["modern", "legacy"];

export interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

// The parts of a JSON-RPC reply the tests read.
export interface ToolReply {
  jsonrpc: string;
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

// A server may answer with one JSON object or with a short SSE stream that
// ends in the JSON-RPC reply, so accept both.
async function readReply(response: Response): Promise<ToolReply> {
  const body = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    // JSON.parse returns unknown data; the status and field checks in the tests catch a wrong shape.
    return JSON.parse(body) as ToolReply;
  }
  const dataLines = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const last = dataLines.at(-1);
  if (!last) throw new Error(`No data event in SSE response: ${body}`);
  return JSON.parse(last) as ToolReply;
}

let nextId = 1;

// How a test request reaches an MCP server. The default is the whole Worker.
export type Send = (url: string, init: RequestInit) => Promise<Response>;
// /mcp needs a signed-in user, so this sends every request as one test user
// (created on first use, an admin of their own company).
let defaultUser: Promise<TestUser> | undefined;

// The test user behind the default sender, as the identity their tools see
// (a new user is the admin of their own company).
export async function defaultCaller(): Promise<Identity> {
  defaultUser ??= createUser();
  return { ...(await defaultUser), role: "admin" };
}

// The key prefix of the default test user's notes in KV, for tests that write to KV directly.
export async function defaultNotePrefix(): Promise<string> {
  const { orgId, userId } = await defaultCaller();
  return `org:${orgId}:user:${userId}:note:`;
}

// What the MCP handler is given for a verified request, for tests that call a handler directly.
export async function defaultAuthInfo(): Promise<AuthInfo> {
  return { token: "", clientId: "test-client", scopes: [], extra: { ...(await defaultCaller()) } };
}

const sendToWorker: Send = async (url, init) => {
  const token = await accessToken(await defaultCaller());
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return exports.default.fetch(url, { ...init, headers });
};

// What a 2026-07-28 client sends on every request.
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// One stateless POST to /mcp for the given method.
export async function rpc(
  lane: Lane,
  method: string,
  params: Record<string, unknown>,
  name?: string,
  send: Send = sendToWorker,
): Promise<ToolReply> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const body: Record<string, unknown> = { ...params };

  if (lane === "modern") {
    headers["MCP-Protocol-Version"] = PROTOCOL_VERSION;
    headers["Mcp-Method"] = method;
    if (name) headers["Mcp-Name"] = name;
    body._meta = MODERN_META;
  }

  const response = await send("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: body }),
  });
  expect(response.status).toBe(200);
  return readReply(response);
}

export function callTool(
  lane: Lane,
  name: string,
  args: Record<string, unknown>,
  send?: Send,
): Promise<ToolReply> {
  return rpc(lane, "tools/call", { name, arguments: args }, name, send);
}

// Calls create_note and returns the saved note, failing the test on any error.
export async function createNote(lane: Lane, title: string, body: string): Promise<Note> {
  const reply = await callTool(lane, "create_note", { title, body });
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError).not.toBe(true);
  // structuredContent is the Note the tool just saved.
  return reply.result?.structuredContent as unknown as Note;
}

// Opens a subscriptions/listen stream asking for resource list changes. Call
// next() for each message the server sends, and close() when done.
export async function listenForResourceChanges(send: Send) {
  const response = await send("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "subscriptions/listen",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "subscriptions/listen",
      params: { notifications: { resourcesListChanged: true }, _meta: MODERN_META },
    }),
  });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error("The listen response has no stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    async next(): Promise<{ method?: string }> {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame.split("\n").find((line) => line.startsWith("data:"));
          // Frames without data are keep-alive comments.
          if (data) return JSON.parse(data.slice("data:".length)) as { method?: string };
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("The listen stream closed early");
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}
