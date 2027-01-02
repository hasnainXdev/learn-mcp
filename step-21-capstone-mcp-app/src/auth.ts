import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { ORG_CLAIM } from "./identity";

// Better Auth is both the OAuth server that signs users in and the source of
// the access tokens /mcp checks. Everything it needs comes in through
// `settings`, so the same function serves the Worker and the schema CLI.
export interface AuthSettings {
  // Where users and sessions live: the D1 binding in the Worker.
  database: BetterAuthOptions["database"];
  // Signs and encrypts Better Auth's own cookies and secrets. A Wrangler secret.
  secret: string;
  // The public origin of this Worker, with no path and no trailing slash.
  baseURL: string;
}

// The identifier of the MCP server: the address clients connect to. Access
// tokens are issued for it (their "aud" claim) and /mcp rejects any other.
export const mcpResource = (baseURL: string): string => `${baseURL}/mcp`;

// Workers cannot share open I/O between requests, so a new instance is built
// for every request. It is cheap: it only wires up configuration.
export function createAuth(settings: AuthSettings) {
  const resource = mcpResource(settings.baseURL);

  const auth = betterAuth({
    database: settings.database,
    secret: settings.secret,
    baseURL: settings.baseURL,

    // Sign-in for people. Email and password needs no outside accounts.
    emailAndPassword: { enabled: true, minPasswordLength: 12 },

    // The JWT plugin signs access tokens with a stable key and publishes the
    // public key at /api/auth/jwks, which is how /mcp checks a token. Its own
    // "/token" route and "set-auth-jwt" header would hand out a session token
    // signed with the same key as access tokens, so both are switched off.
    disabledPaths: ["/token"],

    // Behind Cloudflare the client address is in CF-Connecting-IP, not
    // X-Forwarded-For. Without this, rate limiting uses one shared bucket.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    // Limits how fast one address can guess passwords or hammer the OAuth
    // endpoints (sign-in and sign-up allow 3 tries per 10 seconds, the token
    // endpoint 20 per minute). Two settings are needed here, and both were
    // found by testing the deployed Worker:
    // - "enabled": Better Auth turns rate limiting on only when NODE_ENV is
    //   "production", which a Worker does not set, so it was silently off.
    // - "storage": the default is the memory of one Worker instance, and
    //   Cloudflare runs many instances that start and stop at any time, so the
    //   counts would never add up. The database is shared by all of them.
    rateLimit: { enabled: true, storage: "database" },

    databaseHooks: {
      session: {
        create: {
          // Every user belongs to a company, and every session starts in one.
          // This runs each time someone signs in. The first time, the user has
          // no company yet, so they get a personal one, and as its creator they
          // are its admin. It is done here and not when the user is created,
          // because Better Auth creates the first session before it runs the
          // "user created" hooks, so the session could not start in the company.
          before: async (session): Promise<{ data: typeof session }> => {
            const { adapter } = await auth.$context;
            const firstCompanyId = async () => {
              const memberships = await adapter.findMany<{ organizationId: string }>({
                model: "member",
                where: [{ field: "userId", value: session.userId }],
                limit: 1,
              });
              return memberships[0]?.organizationId;
            };

            let companyId = await firstCompanyId();
            if (!companyId) {
              const user = await adapter.findOne<{ name: string; email: string }>({
                model: "user",
                where: [{ field: "id", value: session.userId }],
              });
              try {
                const company = await auth.api.createOrganization({
                  body: {
                    name: `${user?.name || user?.email.split("@")[0] || "My"}'s company`,
                    // Unique and stable: derived from the user's id, so two
                    // sign-ins at the same moment cannot make two companies.
                    slug: `personal-${session.userId.toLowerCase()}`,
                    userId: session.userId,
                  },
                });
                companyId = company?.id;
              } catch (error) {
                // A simultaneous sign-in created it first: use that one.
                companyId = await firstCompanyId();
                if (!companyId) throw error;
              }
            }
            return { data: companyId ? { ...session, activeOrganizationId: companyId } : session };
          },
        },
      },
    },

    plugins: [
      jwt({ disableSettingJwtHeader: true }),

      // Companies and roles. The creator of a company is an admin; everyone
      // added later is a member unless made an admin.
      organization({ creatorRole: "admin" }),

      // mcp() is the OAuth server. It already includes the OAuth provider, so
      // oauthProvider() must not be added as well.
      mcp({
        // Better Auth has no screens of its own. These are pages the Worker
        // serves: sign in, pick a company, approve the connection.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // The identifier of this MCP server. Tokens are issued for it
        // (their "aud" claim), and /mcp rejects tokens issued for anything else.
        resource,

        // After sign-in and before consent, the user chooses which company this
        // connection is for. The choice is stored with their consent and ends up
        // in the access token, so tools never take a company as input.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }): Promise<boolean> => {
            // Read from the database by user id, not with the request's cookies:
            // right after sign-in this runs before the browser has the new cookie.
            const { adapter } = await auth.$context;
            const memberships = await adapter.findMany<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: user.id }],
            });
            const active = session.activeOrganizationId;
            if (!memberships.some((m) => m.organizationId === active)) return true;
            // Ask once per connection when there is a real choice to make.
            return !isContinuation && memberships.length > 1;
          },
          consentReferenceId: ({ session }): string => {
            const companyId = session.activeOrganizationId;
            if (typeof companyId !== "string" || companyId === "") {
              throw new APIError("BAD_REQUEST", { message: "Choose a company before approving." });
            }
            return companyId;
          },
        },

        // Puts the chosen company into the access token, and refuses to issue
        // one at all (the first sign-in or a refresh) to someone who is no
        // longer a member of it. Tokens last an hour and clients refresh them
        // quietly, so without this a removed person would keep getting new ones.
        // /mcp checks membership on every request as well; this stops it earlier.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId) {
            throw new APIError("FORBIDDEN", { message: "This connection is not tied to a company." });
          }
          const { adapter } = await auth.$context;
          const membership = await adapter.findOne({
            model: "member",
            where: [
              { field: "userId", value: user.id },
              { field: "organizationId", value: referenceId },
            ],
          });
          if (!membership) {
            throw new APIError("FORBIDDEN", { message: "You are no longer a member of this company." });
          }
          return { [ORG_CLAIM]: referenceId };
        },

        // Only the flows an MCP client uses: the person signs in and approves
        // (authorization_code), and the client renews its token (refresh_token).
        // "client_credentials" is machine-to-machine with nobody signed in, which
        // Claude does not support and which has no company or user to act for.
        grantTypes: ["authorization_code", "refresh_token"],

        // Refresh tokens are rotated on every use. Better Auth's MCP default
        // lets an old one be replayed for 30 seconds; 0 turns that off.
        refreshTokenReuseInterval: 0,

        // This Worker builds a new auth instance per request, so remember the
        // seeded resource for the life of the isolate instead of per instance.
        resourceSeedScope: "process",
      }),

      // Client ID Metadata Documents: the preferred way for Claude and ChatGPT
      // to identify themselves. Their client_id is an https URL, and this
      // server fetches the document at that URL to learn the client's name and
      // redirect URIs. Dynamic Client Registration stays off.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

// Builds the auth instance for one request from the Worker's bindings.
export function createAuthFromEnv(env: Env): Auth {
  return createAuth({
    database: env.DB,
    secret: checkedSecret((env as unknown as { BETTER_AUTH_SECRET: string }).BETTER_AUTH_SECRET),
    baseURL: checkedBaseURL(env.BETTER_AUTH_URL),
  });
}

// Better Auth does not stop a Worker with no secret: unless NODE_ENV is
// "production" (a Worker does not set it) it quietly uses a default secret that
// is written in its public source code. Anyone could then forge the signed
// sign-in requests and cookies. So this refuses to run without a real secret,
// and the Worker fails closed with an error instead of starting unsafe.
export const MIN_SECRET_LENGTH = 32;
export function checkedSecret(secret: string | undefined): string {
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `BETTER_AUTH_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters. Set it with: openssl rand -base64 32 | npx wrangler secret put BETTER_AUTH_SECRET`,
    );
  }
  return secret;
}

// The public address must be a clean origin: it becomes the token issuer and
// the base of the MCP server's identifier. It must use https, except on this
// computer while developing.
export function checkedBaseURL(value: string | undefined): string {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new Error("BETTER_AUTH_URL is missing or is not a full address.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("BETTER_AUTH_URL must use https (http is allowed only for localhost).");
  }
  if (url.origin !== value) {
    throw new Error("BETTER_AUTH_URL must be only the origin, with no path and no trailing slash.");
  }
  return url.origin;
}
