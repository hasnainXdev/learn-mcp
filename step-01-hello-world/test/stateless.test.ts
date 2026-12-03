import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// The parts of a JSON-RPC reply this test reads.
interface ToolCallReply {
  jsonrpc: string;
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: { greeting?: string };
  };
  error?: { code: number; message: string };
}

// A server may answer with one JSON object or with a short SSE stream that
// ends in the JSON-RPC reply, so accept both.
async function readReply(response: Response): Promise<ToolCallReply> {
  const body = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    // JSON.parse returns unknown data; the status and field checks below catch a wrong shape.
    return JSON.parse(body) as ToolCallReply;
  }
  const dataLines = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const last = dataLines.at(-1);
  if (!last) throw new Error(`No data event in SSE response: ${body}`);
  return JSON.parse(last) as ToolCallReply;
}

// createMcpHandler serves two kinds of client, and each goes through its own
// code path, so the tests below run against both:
// - "modern": protocol 2026-07-28, no handshake, with the protocol version and
//   client details on every request.
// - "legacy": an older client (the MCP Inspector, for example) that sends a
//   plain tools/call with none of those headers or _meta fields. The handler
//   connects the McpServer to a fresh transport for these requests, so a server
//   shared between requests fails here even though it passes the modern lane.
type Lane = "modern" | "legacy";

async function callGreet(lane: Lane, id: number, name: string): Promise<ToolCallReply> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  const params: Record<string, unknown> = { name: "greet", arguments: { name } };

  if (lane === "modern") {
    headers["MCP-Protocol-Version"] = PROTOCOL_VERSION;
    headers["Mcp-Method"] = "tools/call";
    headers["Mcp-Name"] = "greet";
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
  }

  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  });
  expect(response.status).toBe(200);
  return readReply(response);
}

describe("stateless MCP server", () => {
  it.each<Lane>(["modern", "legacy"])(
    "answers 20 concurrent greet calls, each with its own name (%s clients)",
    async (lane) => {
      // Fixed-width names, so no name is a substring of another.
      const names = Array.from(
        { length: 20 },
        (_, i) => `tester-${String(i + 1).padStart(2, "0")}`,
      );

      // All 20 requests are in flight at the same time.
      const replies = await Promise.all(
        names.map((name, i) => callGreet(lane, i + 1, name)),
      );

      replies.forEach((reply, i) => {
        const name = names[i];
        expect(reply.error).toBeUndefined();
        expect(reply.id).toBe(i + 1);
        expect(reply.result?.isError).not.toBe(true);

        const greeting = reply.result?.structuredContent?.greeting ?? "";
        expect(greeting).toContain(name);
        // A reply that mentions anyone else's name means state leaked between requests.
        for (const other of names.filter((n) => n !== name)) {
          expect(greeting).not.toContain(other);
        }
        expect(reply.result?.content?.[0]?.text).toBe(greeting);
      });
    },
  );
});
