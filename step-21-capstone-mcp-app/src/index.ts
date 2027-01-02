import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// on every request it calls createServer to build a fresh McpServer.
const handler = createMcpHandler(() => createServer(), { route: "/mcp" });

function isAuthPath(pathname: string): boolean {
  return pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/");
}

const DISCOVERY_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function withDiscoveryCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(DISCOVERY_CORS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isPagePath(request: Request): boolean {
  const { pathname } = new URL(request.url);
  if (pathname === "/accept-invitation") return request.method === "GET" || request.method === "POST";
  return request.method === "GET" && ["/sign-in", "/select-company", "/consent"].includes(pathname);
}

function needsToken(request: Request): boolean {
  return new URL(request.url).pathname === "/mcp" && request.method !== "OPTIONS";
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/.well-known/") && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: DISCOVERY_CORS });
    }
    if (isAuthPath(pathname)) {
      const { createAuthFromEnv } = await import("./auth");
      const response = await createAuthFromEnv(env).handler(request);
      return pathname.startsWith("/.well-known/") ? withDiscoveryCors(response) : response;
    }
    if (isPagePath(request)) {
      const { handlePage } = await import("./pages");
      return handlePage(request, env);
    }
    if (pathname === "/" && request.method === "GET") {
      return new Response("Stockroom Inventory", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    if (needsToken(request)) {
      const { serveProtectedMcp } = await import("./mcp-auth");
      return serveProtectedMcp(request, env, (verified, authInfo) => handler.fetch(verified, { authInfo }));
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
