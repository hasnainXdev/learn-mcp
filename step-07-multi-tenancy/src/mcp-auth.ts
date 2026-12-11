import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createAuthFromEnv, mcpResource, type Auth } from "./auth";
import { lookupTenant } from "./db";
import { ORG_CLAIM, roleOf, UNRESOLVED_DATABASE, type Identity, type Tier } from "./identity";
import { logFailure } from "./log";

// Everything between "a request arrives at /mcp" and "a tool runs":
//
// 1. requireMcpAuth checks the bearer token: signature (against our own signing
//    keys), issuer, audience (the token must be issued for THIS server, not
//    another one) and expiry. Without a valid token it answers 401 with a
//    WWW-Authenticate header that tells the client where to find our discovery
//    document, which is how Claude and ChatGPT know to start the sign-in.
// 2. resolveIdentity turns the verified token into the tenant context
//    { userId, orgId, role, tier, requestId }, once per request.
// 3. The identity travels with the request as authInfo, and getIdentity(ctx)
//    reads it inside a tool, resource or prompt handler.

// What the token claims look like once verified. Every field is checked before use.
type Claims = Record<string, unknown>;

// Why a request with a perfectly valid token still cannot go on. It is a 403,
// not a 401: signing in again would not help, so the client must not retry.
class AccessDenied extends Error {}

const stringClaim = (claims: Claims, name: string): string | undefined => {
  const value = claims[name];
  return typeof value === "string" && value !== "" ? value : undefined;
};

// The caller: user and company from the verified token, role from the
// database. The role is read here, on every request, and never kept: if an
// admin removes or demotes someone, their very next call is refused or
// limited. Tokens last an hour, so trusting a role inside one would not do.
export async function resolveIdentity(auth: Auth, claims: Claims): Promise<Identity> {
  const userId = stringClaim(claims, "sub");
  const orgId = stringClaim(claims, ORG_CLAIM);
  if (!userId) throw new AccessDenied("The access token does not name a user. Reconnect the connector.");
  if (!orgId) {
    throw new AccessDenied(
      "The access token is not tied to a company. Reconnect the connector and choose a company.",
    );
  }

  const { adapter } = await auth.$context;
  const membership = await adapter.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: orgId },
    ],
  });
  const role = membership ? roleOf(membership.role) : undefined;
  if (!role) {
    throw new AccessDenied(
      "You are no longer a member of this company. Ask an admin to add you, then reconnect the connector.",
    );
  }
  // Which database holds this company's data, from the server's own tenants table
  // (never from the caller). Tools never act on it: the tenant router does.
  //
  // If the lookup fails (the database is down, or the company's binding is
  // missing) the request is NOT failed here: that would take down tools/list too.
  // The identity carries UNRESOLVED_DATABASE instead, and the router refuses to
  // open any database for it, so a tool call fails closed with its usual
  // "temporarily unavailable" error. Membership was already checked above.
  let route: { tier: Tier; database: string };
  try {
    route = await lookupTenant(orgId);
  } catch (error) {
    logFailure("tenants: could not look up the company's database", error);
    route = { tier: "shared", database: UNRESOLVED_DATABASE };
  }
  return { userId, orgId, role, ...route, requestId: crypto.randomUUID() };
}

// What the MCP SDK passes along with a request. The token itself is left out on
// purpose: tools never see it, so there is nothing for them to forward to
// another service (the MCP spec forbids token passthrough).
function toAuthInfo(claims: Claims, identity: Identity, resource: string): AuthInfo {
  const scope = stringClaim(claims, "scope");
  return {
    token: "",
    clientId: stringClaim(claims, "azp") ?? "",
    scopes: scope ? scope.split(" ") : [],
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(resource),
    extra: { ...identity },
  };
}

const jsonRpcError = (status: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

// A browser-based client (the MCP Inspector, for example) can only read our 401
// and 403 if they carry CORS headers, and it needs WWW-Authenticate to be
// exposed to find the sign-in. Bearer tokens are not cookies, so "*" is safe.
function withChallengeCors(response: Response): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, headers });
}

// Runs one /mcp request. `serve` is the MCP handler: it is called only with a
// verified identity, and its tools read that identity with getIdentity(ctx).
export async function serveProtectedMcp(
  request: Request,
  env: Env,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): Promise<Response> {
  const auth = createAuthFromEnv(env);
  const resource = mcpResource(env.BETTER_AUTH_URL);

  const guarded = requireMcpAuth(
    auth,
    async (verifiedRequest, claims) => {
      let identity: Identity;
      try {
        identity = await resolveIdentity(auth, claims);
      } catch (error) {
        if (error instanceof AccessDenied) return jsonRpcError(403, error.message);
        throw error;
      }
      return serve(verifiedRequest, toAuthInfo(claims, identity, resource));
    },
    // Must be the same identifier as mcp({ resource }) in auth.ts: it is what
    // the token's audience is checked against.
    { resource },
  );

  try {
    return withChallengeCors(await guarded(request));
  } catch (error) {
    // Anything unexpected (the database is down, for example). The details go to
    // the logs; the caller gets a plain error and never a stack trace.
    logFailure("mcp: request failed after authentication", error);
    return jsonRpcError(500, "The server could not handle this request. Try again in a moment.");
  }
}
