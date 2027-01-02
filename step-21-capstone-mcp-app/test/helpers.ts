import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import type { Role } from "../src/identity";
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
export async function defaultCaller(): Promise<TestUser & { role: Role }> {
  defaultUser ??= createUser();
  return { ...(await defaultUser), role: "manager" };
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

// One tool call, exactly as sent: no confirmation is added. test/hardening.test.ts uses it to
// look at the confirmation step itself.
export function callToolRaw(
  lane: Lane,
  name: string,
  args: Record<string, unknown>,
  send?: Send,
): Promise<ToolReply> {
  return rpc(lane, "tools/call", { name, arguments: args }, name, send);
}

// Since step 16 the destructive tools (remove_member, approve_report, bulk_import_orders) answer a
// first call with a summary and a confirmation_token and do nothing. Every older test is about
// what the tool does ONCE A PERSON HAS SAID YES, so this helper plays that person: if the
// answer asks for confirmation, it calls again with the token. A refusal (a member, another
// company, bad input) comes back from the first call and is returned as it is.
export async function callTool(
  lane: Lane,
  name: string,
  args: Record<string, unknown>,
  send?: Send,
): Promise<ToolReply> {
  const first = await callToolRaw(lane, name, args, send);
  const token = first.result?.structuredContent?.confirmation_token;
  if (first.result?.structuredContent?.confirmation_required === true && typeof token === "string") {
    return callToolRaw(lane, name, { ...args, confirmation_token: token }, send);
  }
  return first;
}
