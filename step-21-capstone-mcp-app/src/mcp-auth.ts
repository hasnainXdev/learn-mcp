import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createAuthFromEnv, mcpResource, type Auth } from "./auth";
import { ORG_CLAIM, roleOf, type Identity } from "./identity";
import { logFailure } from "./log";

// Between "a request arrives at /mcp" and "a tool runs":
// 1. requireMcpAuth verifies the bearer token: signature, issuer, audience
//    (issued for THIS server), expiry. On failure it answers 401 with a
//    WWW-Authenticate header pointing at the discovery document.
// 2. resolveIdentity turns the verified claims into { userId, orgId, role,
//    requestId }, reading the membership row on EVERY request so removal or
//    demotion takes effect on the very next call.
// 3. The identity travels as authInfo; tools read it with getIdentity(ctx).

type Claims = Record<string, unknown>;
class AccessDenied extends Error {}

const stringClaim = (claims: Claims, name: string): string | undefined => {
  const value = claims[name];
  return typeof value === "string" && value !== "" ? value : undefined;
};

export async function resolveIdentity(auth: Auth, claims: Claims): Promise<Identity> {
  const userId = stringClaim(claims, "sub");
  const orgId = stringClaim(claims, ORG_CLAIM);
  if (!userId) throw new AccessDenied("The access token does not name a user. Reconnect the connector.");
  if (!orgId) {
    throw new AccessDenied("The access token is not tied to a company. Reconnect the connector and choose a company.");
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
    throw new AccessDenied("You are no longer a member of this company. Ask a manager to add you, then reconnect the connector.");
  }
  return { userId, orgId, role, requestId: crypto.randomUUID() };
}

// The token itself is left out on purpose: tools never see it and cannot
// forward it (the MCP spec forbids token passthrough).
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

function withChallengeCors(response: Response): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, headers });
}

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
    { resource },
  );

  try {
    return withChallengeCors(await guarded(request));
  } catch (error) {
    logFailure("mcp: request failed after authentication", error);
    return jsonRpcError(500, "The server could not handle this request. Try again in a moment.");
  }
}
