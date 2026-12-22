import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkedBaseURL, checkedSecret, mcpResource } from "../src/auth";
import { ORG_CLAIM } from "../src/identity";
import { accessToken, createUser } from "./auth-helpers";

// Checks from the security review of the auth setup. Each one is something
// that was wrong, or could go wrong, and is now guarded.

const BASE = env.BETTER_AUTH_URL;
const RESOURCE = mcpResource(BASE);

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const encode = (value: object): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

async function callMcp(token: string): Promise<Response> {
  return exports.default.fetch(RESOURCE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      Host: new URL(RESOURCE).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

describe("token validation", () => {
  async function claimsFor() {
    const user = await createUser();
    const now = Math.floor(Date.now() / 1000);
    return {
      user,
      claims: {
        iss: `${BASE}/api/auth`,
        sub: user.userId,
        azp: "test-client",
        aud: RESOURCE,
        scope: "openid",
        iat: now,
        exp: now + 600,
        [ORG_CLAIM]: user.orgId,
      },
    };
  }

  it("accepts a properly signed token (so the checks below prove something)", async () => {
    const { user } = await claimsFor();
    expect((await callMcp(await accessToken(user))).status).toBe(200);
  });

  it("rejects a token signed with someone else's key, even under our key id", async () => {
    const { user, claims } = await claimsFor();
    await accessToken(user); // makes sure our signing key exists
    const jwks = (await (await exports.default.fetch(`${BASE}/api/auth/jwks`)).json()) as {
      keys: { kid: string }[];
    };
    const kid = jwks.keys[0]?.kid;
    const { privateKey } = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
    ])) as CryptoKeyPair;
    const head = encode({ alg: "EdDSA", typ: "at+jwt", kid });
    const body = encode(claims);
    const signature = await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(`${head}.${body}`));
    const response = await callMcp(`${head}.${body}.${base64Url(signature)}`);
    expect(response.status).toBe(401);
  });

  it("rejects a token that claims to need no signature", async () => {
    const { claims } = await claimsFor();
    const unsigned = `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.`;
    expect((await callMcp(unsigned)).status).toBe(401);
  });

  it("rejects a token from another issuer", async () => {
    const { user } = await claimsFor();
    const token = await accessToken({ ...user, issuer: "https://other-auth.example.com/api/auth" });
    expect((await callMcp(token)).status).toBe(401);
  });

  it("rejects a token made for a different server, and one with no audience match", async () => {
    const { user } = await claimsFor();
    for (const audience of ["https://other.example.com/mcp", BASE, `${BASE}/mcp/extra`]) {
      expect((await callMcp(await accessToken({ ...user, audience }))).status).toBe(401);
    }
  });

  it("does not accept the token in a query string or another header", async () => {
    const { user } = await claimsFor();
    const token = await accessToken(user);
    const response = await exports.default.fetch(`${RESOURCE}?access_token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Access-Token": token },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });
});

describe("secret and address settings", () => {
  it("refuses to run without a real secret", () => {
    expect(() => checkedSecret(undefined)).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => checkedSecret("")).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => checkedSecret("too-short")).toThrow(/shorter than 32/);
    expect(checkedSecret("a".repeat(32))).toBe("a".repeat(32));
  });

  it("refuses an address that is not a clean https origin", () => {
    expect(() => checkedBaseURL(undefined)).toThrow();
    expect(() => checkedBaseURL("not a url")).toThrow();
    expect(() => checkedBaseURL("http://example.com")).toThrow(/https/);
    expect(() => checkedBaseURL("https://example.com/")).toThrow(/no path and no trailing slash/);
    expect(() => checkedBaseURL("https://example.com/app")).toThrow(/no path/);
    expect(checkedBaseURL("https://example.com")).toBe("https://example.com");
    expect(checkedBaseURL("http://localhost:8787")).toBe("http://localhost:8787");
  });

  it("never hands the secret to a client", async () => {
    const response = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
    const text = await response.text();
    expect(text).not.toContain(env.BETTER_AUTH_SECRET);
    const jwks = await (await exports.default.fetch(`${BASE}/api/auth/jwks`)).text();
    expect(jwks).not.toContain("privateKey");
    expect(jwks).not.toContain(env.BETTER_AUTH_SECRET);
  });
});

describe("CORS and cross-site requests", () => {
  it("lets a browser page read the public discovery documents, and nothing else", async () => {
    const preflight = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`, {
      method: "OPTIONS",
      headers: { Origin: "https://inspector.example", "Access-Control-Request-Method": "GET" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server/api/auth"]) {
      const response = await exports.default.fetch(`${BASE}${path}`, { headers: { Origin: "https://inspector.example" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      // Public documents: no cookies are involved, so credentials are never allowed.
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
    }

    // The sign-in and token endpoints stay closed to other origins.
    const signIn = await exports.default.fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ email: "a@example.com", password: "a-long-test-password-123" }),
    });
    expect(signIn.status).toBe(403);
    expect(signIn.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers /mcp preflight only for pages on localhost or its own address", async () => {
    const ask = (origin: string) =>
      exports.default.fetch(RESOURCE, {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST", Host: new URL(RESOURCE).host },
      });
    expect((await ask("http://localhost:3000")).status).toBeLessThan(300);
    expect((await ask("https://evil.example")).status).toBe(403);
  });

  it("gives the 401 and 403 challenge headers a browser needs, and nothing more", async () => {
    const response = await exports.default.fetch(RESOURCE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000", Host: new URL(RESOURCE).host },
      body: "{}",
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });
});

describe("rate limiting", () => {
  it("stops password guessing from one address", async () => {
    // A made-up address, so this test does not share a count with any other.
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const attempt = async () =>
      (
        await exports.default.fetch(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE, "CF-Connecting-IP": ip },
          body: JSON.stringify({ email: "nobody-here@example.com", password: "a-long-test-password-123" }),
        })
      ).status;

    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push(await attempt());
    expect(statuses[0]).toBe(401);
    expect(statuses).toContain(429);
    // A different address is not affected.
    const other = await exports.default.fetch(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE, "CF-Connecting-IP": "198.51.100.7" },
      body: JSON.stringify({ email: "nobody-here@example.com", password: "a-long-test-password-123" }),
    });
    expect(other.status).toBe(401);
  });
});

describe("pages", () => {
  let realFetch: typeof fetch;
  beforeEach(() => {
    realFetch = globalThis.fetch;
  });
  afterEach(() => vi.restoreAllMocks());

  it("cannot be framed, cached or given a script from elsewhere", async () => {
    // A page that needs a signed request shows a message instead, with the same headers.
    const response = await exports.default.fetch(`${BASE}/sign-in`);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = response.headers.get("content-security-policy") ?? "";
    for (const rule of ["default-src 'none'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) {
      expect(csp).toContain(rule);
    }
    expect(csp).not.toContain("unsafe");
    expect(realFetch).toBeDefined();
  });
});
