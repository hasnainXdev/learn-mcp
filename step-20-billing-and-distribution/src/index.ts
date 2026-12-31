import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// A Durable Object class must be exported from the Worker's main file to be bound.
export { UserState } from "./state/user-state";
export { CompanyUsage } from "./state/company-usage-object";
// The same for the report Workflow class, bound as SALES_REPORT in wrangler.jsonc (step 13).
export { SalesReportWorkflow } from "./reports/workflow";

// Created once, when the Worker starts. The handler holds no request data:
// on every request it calls createServer to build a fresh McpServer, so
// nothing about one request can leak into another.
const handler = createMcpHandler(() => createServer(), { route: "/mcp" });

// Better Auth answers two groups of paths: its own API (sign-in, the OAuth
// endpoints, the signing keys) under /api/auth, and the discovery documents
// clients look for under /.well-known (the authorization server's metadata
// and this MCP server's protected-resource metadata).
function isAuthPath(pathname: string): boolean {
  return pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/");
}

// The discovery documents under /.well-known are public and carry no secrets,
// so a page in a browser (the MCP Inspector, for example) may read them from
// any origin. Nothing else gets this: no cookies are involved, and the sign-in
// and token endpoints stay closed to other origins.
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

// The screens a person sees while connecting (sign in, choose a company, approve),
// and the page where an invited person joins a company.
function isPagePath(request: Request): boolean {
  const { pathname } = new URL(request.url);
  if (pathname === "/accept-invitation") return request.method === "GET" || request.method === "POST";
  return request.method === "GET" && ["/sign-in", "/select-company", "/consent"].includes(pathname);
}

// OPTIONS is the browser's preflight question before a real request. It carries
// no token by design, and the handler answers it with the CORS headers.
function needsToken(request: Request): boolean {
  return new URL(request.url).pathname === "/mcp" && request.method !== "OPTIONS";
}

// Export an object with fetch, never the handler itself: Wrangler treats a
// function as the default export as a WorkerEntrypoint class.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/.well-known/") && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: DISCOVERY_CORS });
    }
    if (isAuthPath(pathname)) {
      // Better Auth is large, so it is loaded on the first sign-in request
      // instead of when the Worker starts: /mcp requests never pay for it.
      const { createAuthFromEnv } = await import("./auth");
      // A new auth instance per request: a Worker cannot keep open I/O between requests.
      const response = await createAuthFromEnv(env).handler(request);
      return pathname.startsWith("/.well-known/") ? withDiscoveryCors(response) : response;
    }
    if (isPagePath(request)) {
      const { handlePage } = await import("./pages");
      return handlePage(request, env);
    }
    if (pathname === "/stripe/webhook") {
      // Signed by Stripe, never by a browser: verified in src/billing/webhook.ts.
      const { handleStripeWebhook } = await import("./billing/webhook");
      return handleStripeWebhook(request);
    }
    // Where Stripe Checkout sends the browser back. It changes nothing: only the webhook does.
    if (pathname === "/" && request.method === "GET") {
      const paid = new URL(request.url).searchParams.get("checkout") === "success";
      return new Response(paid ? "Payment received. Return to your chat and ask to see your plan." : "Stockroom Sales. Checkout was not completed.", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    // A health check for deploy scripts and uptime monitors: public, no data, no version, nothing to learn
    // from it. (scripts/smoke.sh calls it after every deploy.)
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }
    if (needsToken(request)) {
      // Loaded only for /mcp requests, like Better Auth above. The handler is
      // called with the verified caller's identity, and never without one.
      const { serveProtectedMcp } = await import("./mcp-auth");
      return serveProtectedMcp(request, env, (verified, authInfo) =>
        handler.fetch(verified, { authInfo }),
      );
    }
    return handler(request, env, ctx);
  },

  // The queue consumer (step 12): Cloudflare calls this with a batch of messages from either
  // queue this Worker consumes. The dead-letter queue is the one named "...-dlq".
  async queue(batch) {
    // The events queue (step 15) delivers webhooks; the other two are the order imports.
    if (batch.queue.includes("-events")) {
      const { handleEventBatch } = await import("./events/queue");
      await handleEventBatch(batch);
      return;
    }
    const { handleDeadLetterBatch, handleImportBatch } = await import("./imports/consumer");
    if (batch.queue.endsWith("-dlq")) await handleDeadLetterBatch(batch);
    else await handleImportBatch(batch);
  },
} satisfies ExportedHandler<Env>;
