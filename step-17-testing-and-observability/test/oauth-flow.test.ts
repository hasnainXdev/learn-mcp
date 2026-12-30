import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFromEnv, mcpResource } from "../src/auth";
import { ORG_CLAIM } from "../src/identity";

// The whole connect flow, the way Claude or ChatGPT drives it: send the person
// to authorize, they sign in, choose a company, approve, and the client trades
// the code for a token that /mcp then accepts. Only the client's own metadata
// document is faked (the network call to its address); everything else is the
// real Worker, with the real pages, database and signing keys.

const BASE = env.BETTER_AUTH_URL;
const RESOURCE = mcpResource(BASE);
const CLIENT_ID = "https://client.example.com/client.json";
const REDIRECT_URI = "https://client.example.com/callback";

beforeEach(() => {
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (new Request(input).url !== CLIENT_ID) return realFetch(input, init);
    return Response.json({
      client_id: CLIENT_ID,
      client_name: "Example Assistant",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });
});
afterEach(() => vi.restoreAllMocks());

// A browser's cookies, which is all that carries the sign-in between steps.
class Browser {
  private cookies = new Map<string, string>();
  // Each browser comes from its own address, because sign-up is rate limited
  // per address (3 per 10 seconds) and these tests sign up several people quickly.
  private ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;

  async send(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Origin", BASE);
    headers.set("CF-Connecting-IP", this.ip);
    if (this.cookies.size) {
      headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const response = await exports.default.fetch(new URL(path, BASE).toString(), {
      ...init,
      headers,
      redirect: "manual",
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }

  async postJson(path: string, body: Record<string, unknown>): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  }
}

const base64Url = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function pkcePair() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

// What the client does first: send the person to the authorize address.
// Returns where Better Auth sends them next.
async function authorize(browser: Browser, challenge: string, state: string): Promise<URL> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const response = await browser.send(`/api/auth/oauth2/authorize?${query}`);
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location") ?? "", BASE);
}

// Opens one of our pages and returns its text and the signed query it carries.
async function openPage(browser: Browser, location: URL) {
  const response = await browser.send(location.pathname + location.search);
  expect(response.status).toBe(200);
  const html = await response.text();
  const raw = /data-oauth-query="([^"]*)"/.exec(html)?.[1];
  expect(raw).toBeDefined();
  // The page escapes the query for HTML; the script reads it back unescaped.
  const oauthQuery = (raw as string).replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
  return { response, html, oauthQuery };
}

// The client trades the authorization code for a token.
async function exchangeCode(redirect: string, verifier: string, state: string) {
  const callback = new URL(redirect);
  expect(callback.origin + callback.pathname).toBe(REDIRECT_URI);
  expect(callback.searchParams.get("state")).toBe(state);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  const response = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code as string,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      resource: RESOURCE,
    }),
  });
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as { access_token: string; refresh_token?: string };
  const part = (index: number) =>
    JSON.parse(
      atob(tokens.access_token.split(".")[index]?.replace(/-/g, "+").replace(/_/g, "/") ?? ""),
    ) as Record<string, unknown>;
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    header: part(0),
    payload: part(1),
  };
}

async function listTools(accessToken: string): Promise<Response> {
  return exports.default.fetch(RESOURCE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
      // A real client always sends Host. The handler checks it on localhost addresses.
      Host: new URL(RESOURCE).host,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

const uniqueEmail = () => `${crypto.randomUUID()}@example.com`;

describe("connecting a client", () => {
  it("signs a new person up, asks for approval, and issues a token /mcp accepts", async () => {
    const browser = new Browser();
    const { verifier, challenge } = await pkcePair();
    const state = crypto.randomUUID();

    // 1. Nobody is signed in, so Better Auth sends the person to our sign-in page.
    const toSignIn = await authorize(browser, challenge, state);
    expect(toSignIn.pathname).toBe("/sign-in");
    const signIn = await openPage(browser, toSignIn);
    expect(signIn.html).toContain("Create an account");
    // Another site cannot frame these pages or run its own script in them.
    const csp = signIn.response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");

    // 2. They create an account. Better Auth answers with where to go next.
    const signedUp = await browser.postJson("/api/auth/sign-up/email", {
      email: uniqueEmail(),
      password: "a-long-test-password-123",
      name: "Flow User",
      oauth_query: signIn.oauthQuery,
    });
    expect(signedUp.status).toBe(200);
    const next = (await signedUp.json()) as { redirect: boolean; url: string };
    expect(next.redirect).toBe(true);

    // 3. One company, so there is nothing to choose: straight to approval.
    const toConsent = new URL(next.url, BASE);
    expect(toConsent.pathname).toBe("/consent");
    const consent = await openPage(browser, toConsent);
    expect(consent.html).toContain("Example Assistant");
    expect(consent.html).toContain("client.example.com");
    expect(consent.html).toContain("Flow User&#39;s company");

    // 4. They approve, and the client gets a code at its own address.
    const approved = await browser.postJson("/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: consent.oauthQuery,
    });
    expect(approved.status).toBe(200);
    const { url } = (await approved.json()) as { url: string };
    const { accessToken, payload, header } = await exchangeCode(url, verifier, state);
    // Real access tokens say what they are, so a resource server can refuse any
    // other kind of token signed with the same key (Better Auth 1.8 will insist).
    expect(header.typ).toBe("at+jwt");

    // 5. The token is for this server, names the company, and /mcp accepts it.
    expect(payload.iss).toBe(`${BASE}/api/auth`);
    // With the openid scope the token is also valid for Better Auth's userinfo address.
    expect(payload.aud).toContain(RESOURCE);
    expect(payload.azp).toBe(CLIENT_ID);
    const { adapter } = await createAuthFromEnv(env).$context;
    const membership = await adapter.findOne<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: String(payload.sub) }],
    });
    expect(payload[ORG_CLAIM]).toBe(membership?.organizationId);
    expect(membership?.role).toBe("admin");

    const mcp = await listTools(accessToken);
    expect(mcp.status).toBe(200);
  });

  it("lets someone in two companies choose which one the connection is for", async () => {
    const browser = new Browser();
    const { verifier, challenge } = await pkcePair();
    const state = crypto.randomUUID();

    // An existing person, signed in, who belongs to two companies.
    const signedUp = await browser.postJson("/api/auth/sign-up/email", {
      email: uniqueEmail(),
      password: "a-long-test-password-123",
      name: "Two Hats",
    });
    const { user } = (await signedUp.json()) as { user: { id: string } };
    const auth = createAuthFromEnv(env);
    const second = await auth.api.createOrganization({
      body: { name: "Second Co", slug: `second-${user.id.toLowerCase()}`, userId: user.id },
    });
    expect(second?.id).toBeTruthy();

    // Better Auth asks which company before it asks for approval.
    const toChoose = await authorize(browser, challenge, state);
    expect(toChoose.pathname).toBe("/select-company");
    const choose = await openPage(browser, toChoose);
    expect(choose.html).toContain("Second Co");
    expect(choose.html).toContain("Two Hats&#39;s company");

    await browser.postJson("/api/auth/organization/set-active", {
      organizationId: second?.id,
      oauth_query: choose.oauthQuery,
    });
    const continued = await browser.postJson("/api/auth/oauth2/continue", {
      postLogin: true,
      oauth_query: choose.oauthQuery,
    });
    expect(continued.status).toBe(200);
    const toConsent = new URL(((await continued.json()) as { url: string }).url, BASE);
    expect(toConsent.pathname).toBe("/consent");

    // The approval page names the company that was chosen.
    const consent = await openPage(browser, toConsent);
    expect(consent.html).toContain("Second Co");
    const approved = await browser.postJson("/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: consent.oauthQuery,
    });
    const { url } = (await approved.json()) as { url: string };
    const { payload } = await exchangeCode(url, verifier, state);
    expect(payload[ORG_CLAIM]).toBe(second?.id);
  });

  it("sends the client back with access_denied when the person says no", async () => {
    const browser = new Browser();
    const { challenge } = await pkcePair();
    const state = crypto.randomUUID();
    const signIn = await openPage(browser, await authorize(browser, challenge, state));
    const signedUp = await browser.postJson("/api/auth/sign-up/email", {
      email: uniqueEmail(),
      password: "a-long-test-password-123",
      name: "Careful",
      oauth_query: signIn.oauthQuery,
    });
    const consentUrl = new URL(((await signedUp.json()) as { url: string }).url, BASE);
    const consent = await openPage(browser, consentUrl);
    const denied = await browser.postJson("/api/auth/oauth2/consent", {
      accept: false,
      oauth_query: consent.oauthQuery,
    });
    const { url } = (await denied.json()) as { url: string };
    expect(new URL(url).searchParams.get("error")).toBe("access_denied");
    expect(new URL(url).searchParams.get("code")).toBeNull();
  });
});

describe("tokens and company membership", () => {
  async function connectNewPerson() {
    const browser = new Browser();
    const { verifier, challenge } = await pkcePair();
    const state = crypto.randomUUID();
    const signIn = await openPage(browser, await authorize(browser, challenge, state));
    const signedUp = await browser.postJson("/api/auth/sign-up/email", {
      email: uniqueEmail(),
      password: "a-long-test-password-123",
      name: "Leaver",
      oauth_query: signIn.oauthQuery,
    });
    const consent = await openPage(browser, new URL(((await signedUp.json()) as { url: string }).url, BASE));
    const approved = await browser.postJson("/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: consent.oauthQuery,
    });
    const { url } = (await approved.json()) as { url: string };
    return exchangeCode(url, verifier, state);
  }

  const refresh = (refreshToken: string) =>
    exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        resource: RESOURCE,
      }),
    });

  it("renews a token for a current member, and refuses once they have left the company", async () => {
    const { refreshToken, payload } = await connectNewPerson();
    expect(refreshToken).toBeTruthy();

    // Still a member: the client can renew quietly, as it does every hour.
    const renewed = await refresh(refreshToken as string);
    expect(renewed.status).toBe(200);
    const next = (await renewed.json()) as { refresh_token?: string };

    // Removed from the company: no new token, even with a valid refresh token.
    const { adapter } = await createAuthFromEnv(env).$context;
    await adapter.deleteMany({
      model: "member",
      where: [
        { field: "userId", value: String(payload.sub) },
        { field: "organizationId", value: String(payload[ORG_CLAIM]) },
      ],
    });
    const refused = await refresh((next.refresh_token ?? refreshToken) as string);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await refused.text()).not.toContain("access_token");
  });
});

describe("a client whose metadata address redirects", () => {
  it("is not trusted, and the redirect is not followed", async () => {
    // The fake client address answers with a redirect to somewhere else.
    vi.restoreAllMocks();
    const realFetch = globalThis.fetch;
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new Request(input).url;
      if (!url.startsWith("https://redirecting.example.com/")) return realFetch(input, init);
      calls.push(url);
      return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/client.json" } });
    });

    const browser = new Browser();
    const { challenge } = await pkcePair();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "https://redirecting.example.com/client.json",
      redirect_uri: "https://redirecting.example.com/callback",
      scope: "openid",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const response = await browser.send(`/api/auth/oauth2/authorize?${query}`);
    // Not sent on to sign-in: the client was refused.
    expect(response.headers.get("location") ?? "").not.toContain("/sign-in");
    expect(response.status).toBeGreaterThanOrEqual(300);
    // The only request made was to the address the client gave. The redirect was not followed.
    expect(calls).toEqual(["https://redirecting.example.com/client.json"]);
  });
});

describe("the pages check what they are given", () => {
  it("refuses to open on its own, without a signed request", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      const response = await exports.default.fetch(`${BASE}${path}`);
      expect(response.status).toBe(400);
    }
  });

  it("refuses a request whose details were changed after it was signed", async () => {
    const browser = new Browser();
    const { challenge } = await pkcePair();
    const toSignIn = await authorize(browser, challenge, "state-1");
    // Swap the address the code would be sent to.
    toSignIn.searchParams.set("redirect_uri", "https://evil.example.com/callback");
    const response = await exports.default.fetch(`${BASE}/sign-in${toSignIn.search}`);
    expect(response.status).toBe(400);
  });

  it("will not show the approval page to someone who is not signed in", async () => {
    const browser = new Browser();
    const { challenge } = await pkcePair();
    const signIn = await openPage(browser, await authorize(browser, challenge, "state-2"));
    // The same signed request, used by someone with no session.
    const response = await exports.default.fetch(
      `${BASE}/consent?${signIn.oauthQuery}`,
    );
    expect(response.status).toBe(401);
  });
});
