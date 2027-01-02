import { env } from "cloudflare:workers";
import { createAuthFromEnv, mcpResource } from "../src/auth";
import { ORG_CLAIM, type Role } from "../src/identity";

// Helpers for tests that need real users, companies and access tokens. They go
// through Better Auth itself, so the tests exercise the same tables and the
// same signing keys as the running server.

const auth = () => createAuthFromEnv(env as unknown as Env);

export interface TestUser {
  userId: string;
  // Their personal company, created when they first signed in. They are its admin.
  orgId: string;
}

export const TEST_PASSWORD = "a-long-test-password-123";

export async function createUser(email = `${crypto.randomUUID()}@example.com`): Promise<TestUser & { email: string }> {
  const a = auth();
  const { user } = await a.api.signUpEmail({
    body: {
      email,
      password: TEST_PASSWORD,
      name: "Test User",
    },
  });
  const { adapter } = await a.$context;
  const membership = await adapter.findOne<{ organizationId: string }>({
    model: "member",
    where: [{ field: "userId", value: user.id }],
  });
  if (!membership) throw new Error("The new user was not given a company.");
  return { userId: user.id, orgId: membership.organizationId, email };
}

// The Cookie header of a browser that has signed in as this user, for tests of the
// pages that need a signed-in person (such as /accept-invitation).
export async function sessionCookie(email: string): Promise<string> {
  const response = await auth().api.signInEmail({ body: { email, password: TEST_PASSWORD }, asResponse: true });
  const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  if (cookies.length === 0) throw new Error("Signing in set no cookie.");
  return cookies.join("; ");
}

// Adds a person to a company with a role (as an admin would).
const storedRole = (role: Role) => (role === "manager" ? "admin" : "member");

export async function addMember(orgId: string, userId: string, role: Role): Promise<void> {
  const { adapter } = await auth().$context;
  await adapter.create({
    model: "member",
    data: { organizationId: orgId, userId, role: storedRole(role), createdAt: new Date() },
  });
}

export async function setRole(orgId: string, userId: string, role: Role): Promise<void> {
  const { adapter } = await auth().$context;
  await adapter.updateMany({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
    update: { role: storedRole(role) },
  });
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  const { adapter } = await auth().$context;
  await adapter.deleteMany({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  });
}

interface TokenOptions {
  userId: string;
  // The company the user chose when they connected. Left out to test a token without one.
  orgId?: string;
  // Who the token was issued for. Defaults to this server.
  audience?: string;
  // Seconds from now until it expires. Negative means already expired.
  expiresIn?: number;
  // Who issued it. Defaults to this server's OAuth issuer.
  issuer?: string;
}

// A properly signed access token, as the OAuth server would issue after sign-in.
export async function accessToken(options: TokenOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth().api.signJWT({
    body: {
      payload: {
        // The OAuth server puts its issuer address here: the base address
        // plus Better Auth's path. signJWT would use the bare base address.
        iss: options.issuer ?? `${env.BETTER_AUTH_URL}/api/auth`,
        sub: options.userId,
        azp: "test-client",
        aud: options.audience ?? mcpResource(env.BETTER_AUTH_URL),
        scope: "openid",
        iat: now,
        exp: now + (options.expiresIn ?? 600),
        ...(options.orgId ? { [ORG_CLAIM]: options.orgId } : {}),
      },
    },
  });
  return token;
}

// Better Auth's own database adapter, to read and plant rows in tests the way the server's code does.
export async function authAdapter() {
  return (await auth().$context).adapter;
}
