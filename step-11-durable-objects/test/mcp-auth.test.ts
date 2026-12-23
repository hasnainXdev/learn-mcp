import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mcpResource } from "../src/auth";
import { getIdentity, ORG_CLAIM, type Identity } from "../src/identity";
import { serveProtectedMcp } from "../src/mcp-auth";
import {
  accessToken,
  addMember,
  createUser,
  removeMember,
  setRole,
} from "./auth-helpers";
import { LANES, rpc, type Send } from "./helpers";

const MCP_URL = "https://example.com/mcp";
const LIST_TOOLS = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

// A request to the whole Worker, with whatever Authorization header the test wants.
function post(authorization?: string): Promise<Response> {
  return exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: LIST_TOOLS,
  });
}

describe("/mcp requires a verified token", () => {
  it("answers 401 with discovery info when there is no token", async () => {
    const response = await post();
    expect(response.status).toBe(401);

    // The header that tells the client where to find out how to sign in.
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBeDefined();

    // A JSON-RPC error body, as MCP clients expect.
    const body = (await response.json()) as { jsonrpc: string; error: { message: string } };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.message).toBeTruthy();

    // A browser-based client can read the header only if it is exposed.
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    // The address in the header really serves the document, and it names this server.
    const metadata = await exports.default.fetch(metadataUrl as string);
    expect(metadata.status).toBe(200);
    const document = (await metadata.json()) as { resource: string; authorization_servers: string[] };
    expect(document.resource).toBe(mcpResource(env.BETTER_AUTH_URL));
    expect(document.authorization_servers).toHaveLength(1);
  });

  it("rejects a token that is not a valid access token", async () => {
    const response = await post("Bearer not-a-real-token");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("rejects a token issued for a different server", async () => {
    const user = await createUser();
    const token = await accessToken({ ...user, audience: "https://other-server.example.com/mcp" });
    const response = await post(`Bearer ${token}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("rejects an expired token", async () => {
    const user = await createUser();
    const token = await accessToken({ ...user, expiresIn: -60 });
    expect((await post(`Bearer ${token}`)).status).toBe(401);
  });

  it("lets a valid token through, for every kind of client", async () => {
    for (const lane of LANES) {
      const reply = await rpc(lane, "tools/list", {});
      expect(reply.error).toBeUndefined();
    }
  });

  it("answers a browser's preflight question without a token", async () => {
    const response = await exports.default.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: {
        // The handler only accepts browser pages served from localhost or its own address.
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      },
    });
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("access-control-allow-origin")).toBeTruthy();
  });
});

// A stand-in MCP server with one tool that reports who is calling, served
// through the real protection in front of /mcp. It shows what a tool handler sees.
const whoamiServer = createMcpHandler(() => {
  const server = new McpServer({ name: "whoami", version: "0.0.0" });
  server.registerTool(
    "whoami",
    {
      description: "Reports the caller's identity.",
      inputSchema: z.object({}),
      outputSchema: z.object({ userId: z.string(), orgId: z.string(), role: z.string(), tier: z.string(), database: z.string(), requestId: z.string() }),
    },
    async (_args, ctx) => {
      const identity = getIdentity(ctx);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(identity) }],
        structuredContent: { ...identity },
      };
    },
  );
  return server;
});

function sendAs(token: string): Send {
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return serveProtectedMcp(new Request(url, { ...init, headers }), env, (request, authInfo) =>
      whoamiServer.fetch(request, { authInfo }),
    );
  };
}

async function whoami(lane: (typeof LANES)[number], token: string): Promise<Identity> {
  const reply = await rpc(lane, "tools/call", { name: "whoami", arguments: {} }, "whoami", sendAs(token));
  expect(reply.error).toBeUndefined();
  return reply.result?.structuredContent as unknown as Identity;
}

describe("the caller's identity inside a tool handler", () => {
  it("is the token's user and company, with the role from the database", async () => {
    const user = await createUser();
    const token = await accessToken(user);
    for (const lane of LANES) {
      // A new user is the admin of their own personal company, on the shared
      // tier (every company is, until build step 4 adds the tenants table).
      expect(await whoami(lane, token)).toEqual({
        userId: user.userId,
        orgId: user.orgId,
        role: "admin",
        tier: "shared",
        database: "HYPERDRIVE",
        requestId: expect.any(String),
      });
    }
  });

  it("gives every request its own request id", async () => {
    const user = await createUser();
    const token = await accessToken(user);
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add((await whoami("modern", token)).requestId);
    expect(ids.size).toBe(5);
  });

  it("reads the role again on every request, so a demotion takes effect at once", async () => {
    const admin = await createUser();
    const colleague = await createUser();
    await addMember(admin.orgId, colleague.userId, "admin");
    // One token, valid for the whole test, issued while the colleague was an admin.
    const token = await accessToken({ userId: colleague.userId, orgId: admin.orgId });

    expect((await whoami("modern", token)).role).toBe("admin");
    await setRole(admin.orgId, colleague.userId, "member");
    expect((await whoami("modern", token)).role).toBe("member");
  });

  it("refuses a user who has been removed from the company, even with a valid token", async () => {
    const admin = await createUser();
    const colleague = await createUser();
    await addMember(admin.orgId, colleague.userId, "member");
    const token = await accessToken({ userId: colleague.userId, orgId: admin.orgId });
    expect((await whoami("modern", token)).role).toBe("member");

    await removeMember(admin.orgId, colleague.userId);
    const response = await sendAs(token)(MCP_URL, { method: "POST", body: LIST_TOOLS });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/no longer a member/);
  });

  it("does not trust a company in the token that the user does not belong to", async () => {
    const mine = await createUser();
    const someoneElse = await createUser();
    const token = await accessToken({ userId: mine.userId, orgId: someoneElse.orgId });
    const response = await sendAs(token)(MCP_URL, { method: "POST", body: LIST_TOOLS });
    expect(response.status).toBe(403);
  });

  it("refuses a token that names no company", async () => {
    const user = await createUser();
    const token = await accessToken({ userId: user.userId });
    const response = await sendAs(token)(MCP_URL, { method: "POST", body: LIST_TOOLS });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/company/);
    // The claim name is what the server reads the company from.
    expect(ORG_CLAIM).toContain("org_id");
  });

  it("has no identity unless the request went through the token check", () => {
    expect(() => getIdentity({})).toThrow(/no verified identity/);
    expect(() => getIdentity({ http: { authInfo: { token: "", clientId: "", scopes: [] } } })).toThrow(
      /no verified identity/,
    );
  });
});
