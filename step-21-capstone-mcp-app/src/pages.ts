import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createAuthFromEnv, type Auth } from "./auth";
import { acceptInvitation, previewInvitation } from "./members";

// The three screens Better Auth sends a person to while they connect Claude or
// ChatGPT: sign in, choose a company, approve the connection. Better Auth has no
// screens of its own, so they are plain HTML served by this Worker. They need no
// framework: each one posts to Better Auth's own endpoints and follows the
// redirect it answers with.
//
// How the flow moves: a client sends the person to /api/auth/oauth2/authorize.
// Better Auth redirects to one of these pages and puts the original request in
// the address, signed so nobody can change it on the way (the "oauth_query").
// Each page checks that signature on the server, then sends the same signed
// query back with the person's answer, and Better Auth says where to go next.

const esc = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// A random value that lets this page's own inline script and style run and
// nothing else (see the Content-Security-Policy below).
function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

const STYLE = `
  :root { color-scheme: light dark; --fg: #1a1a1a; --bg: #f6f6f4; --card: #fff; --muted: #666; --line: #ddd; --accent: #0b5fff; --danger: #b00020; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --bg: #151515; --card: #1f1f1f; --muted: #aaa; --line: #3a3a3a; --accent: #6b9bff; --danger: #ff6b81; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 26rem; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  p { margin: .5rem 0; }
  .muted { color: var(--muted); font-size: .9rem; }
  label { display: block; margin: .9rem 0 .25rem; font-weight: 600; font-size: .9rem; }
  input[type=text], input[type=email], input[type=password] { width: 100%; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  button { font: inherit; padding: .65rem 1rem; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: .6; cursor: wait; }
  .row { display: flex; gap: .6rem; margin-top: 1.1rem; }
  .row button { flex: 1; }
  .choice { display: flex; gap: .6rem; align-items: center; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: 8px; margin: .5rem 0; cursor: pointer; }
  .choice input { margin: 0; }
  ul { padding-left: 1.2rem; margin: .5rem 0; }
  .error { color: var(--danger); min-height: 1.4em; margin-top: .8rem; font-size: .9rem; }
  .link { background: none; border: 0; padding: 0; color: var(--accent); text-decoration: underline; }
  dl { margin: .8rem 0; } dt { font-weight: 600; font-size: .85rem; color: var(--muted); } dd { margin: 0 0 .5rem; word-break: break-all; }
`;

// What every page shares. The Content-Security-Policy is strict on purpose: the
// consent page decides whether a program may act for someone, so another site
// must not be able to frame it, and nothing but this page's own script may run.
function page(title: string, body: string, script = ""): Response {
  const nonce = newNonce();
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style nonce="${nonce}">${STYLE}</style></head>
<body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // These pages show per-person, per-request content.
      "Cache-Control": "no-store",
    },
  });
}

function message(status: number, title: string, text: string): Response {
  const response = page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
  return new Response(response.body, { status, headers: response.headers });
}

// The part of the address Better Auth signed, checked on the server. Null when
// it is missing, changed or expired.
async function verifiedOAuthQuery(auth: Auth, request: Request): Promise<string | null> {
  const params = new URL(request.url).searchParams;
  const signed = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const query = new URLSearchParams([...params].filter(([key]) => signed.has(key))).toString();
  if (!params.has("sig")) return null;
  const { secret } = await auth.$context;
  return (await verifyOAuthQueryParams(query, secret)) ? query : null;
}

// The script every page uses to post to Better Auth and follow its answer. It
// is written once and sent as text, so it is covered by the page's nonce.
const POST_SCRIPT = `
  const form = document.querySelector("form");
  const errorBox = document.querySelector(".error");
  const oauthQuery = form.dataset.oauthQuery;
  async function post(path, body) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ...body, oauth_query: oauthQuery }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong. Try again.");
    return data;
  }
  function go(data) {
    if (data && data.redirect && data.url) { window.location.assign(data.url); return true; }
    return false;
  }
  function busy(on) { form.querySelectorAll("button").forEach((b) => (b.disabled = on)); }
`;

// ---------- /sign-in ----------

const SIGN_IN_SCRIPT = `${POST_SCRIPT}
  let creating = false;
  const title = document.querySelector("h1");
  const nameField = document.getElementById("name-field");
  const toggle = document.getElementById("toggle");
  const submit = document.getElementById("submit");
  const password = document.getElementById("password");
  toggle.addEventListener("click", () => {
    creating = !creating;
    nameField.hidden = !creating;
    title.textContent = creating ? "Create your account" : "Sign in";
    submit.textContent = creating ? "Create account" : "Sign in";
    toggle.textContent = creating ? "I already have an account" : "Create an account";
    password.autocomplete = creating ? "new-password" : "current-password";
    errorBox.textContent = "";
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.textContent = "";
    busy(true);
    try {
      const email = form.elements.email.value;
      const pass = form.elements.password.value;
      const data = creating
        ? await post("/api/auth/sign-up/email", { email, password: pass, name: form.elements.name.value || email.split("@")[0] })
        : await post("/api/auth/sign-in/email", { email, password: pass });
      // Better Auth answers with where the connection goes next. Without that
      // the page was opened on its own, not from a connector.
      if (!go(data)) errorBox.textContent = "Signed in, but there is no connection waiting. Start again from your connector.";
    } catch (error) {
      errorBox.textContent = error.message;
    }
    busy(false);
  });
`;

async function signInPage(auth: Auth, request: Request): Promise<Response> {
  const query = await verifiedOAuthQuery(auth, request);
  if (!query) {
    return message(
      400,
      "Start from your connector",
      "This page opens when you add Stockroom as a connector in Claude or ChatGPT. Go back there and connect again.",
    );
  }
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p class="muted">To connect Stockroom's inventory assistant to your AI assistant.</p>
<form data-oauth-query="${esc(query)}">
  <div id="name-field" hidden><label for="name">Your name</label><input id="name" name="name" type="text" autocomplete="name"></div>
  <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="12" required>
  <p class="muted">At least 12 characters when you create an account.</p>
  <div class="row"><button id="submit" class="primary" type="submit">Sign in</button></div>
  <p><button id="toggle" class="link" type="button">Create an account</button></p>
  <p class="error" role="alert"></p>
</form>`,
    SIGN_IN_SCRIPT,
  );
}

// ---------- /select-company ----------

const SELECT_COMPANY_SCRIPT = `${POST_SCRIPT}
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.textContent = "";
    busy(true);
    try {
      const chosen = form.querySelector("input[name=company]:checked");
      if (!chosen) throw new Error("Choose a company.");
      // Better Auth checks the person belongs to the company they choose.
      await post("/api/auth/organization/set-active", { organizationId: chosen.value });
      const data = await post("/api/auth/oauth2/continue", { postLogin: true });
      if (!go(data)) throw new Error("Could not continue. Start again from your connector.");
    } catch (error) {
      errorBox.textContent = error.message;
      busy(false);
    }
  });
`;

async function selectCompanyPage(auth: Auth, request: Request): Promise<Response> {
  const query = await verifiedOAuthQuery(auth, request);
  if (!query) return message(400, "Start from your connector", "This link has expired. Go back to your connector and connect again.");

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return message(401, "Sign in first", "Your sign-in has expired. Go back to your connector and connect again.");
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const active = session.session.activeOrganizationId;

  const choices = companies
    .map(
      (company) =>
        `<label class="choice"><input type="radio" name="company" value="${esc(company.id)}"${company.id === active ? " checked" : ""}> ${esc(company.name)}</label>`,
    )
    .join("");
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">The inventory data your assistant can reach belongs to this company. You can connect again to choose another.</p>
<form data-oauth-query="${esc(query)}">
  ${choices || '<p class="error">You do not belong to a company yet.</p>'}
  <div class="row"><button class="primary" type="submit"${choices ? "" : " disabled"}>Continue</button></div>
  <p class="error" role="alert"></p>
</form>`,
    SELECT_COMPANY_SCRIPT,
  );
}

// ---------- /consent ----------

const SCOPE_TEXT: Record<string, string> = {
  openid: "Know who you are",
  profile: "See your name",
  email: "See your email address",
  offline_access: "Stay connected until you disconnect it",
};

const CONSENT_SCRIPT = `${POST_SCRIPT}
  document.querySelectorAll("button[data-accept]").forEach((button) => {
    button.addEventListener("click", async () => {
      errorBox.textContent = "";
      busy(true);
      try {
        const data = await post("/api/auth/oauth2/consent", { accept: button.dataset.accept === "true" });
        if (!go(data)) throw new Error("Could not continue. Start again from your connector.");
      } catch (error) {
        errorBox.textContent = error.message;
        busy(false);
      }
    });
  });
`;

const hostOf = (value: string): string => {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
};

async function consentPage(auth: Auth, request: Request): Promise<Response> {
  const query = await verifiedOAuthQuery(auth, request);
  if (!query) return message(400, "Start from your connector", "This link has expired. Go back to your connector and connect again.");

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return message(401, "Sign in first", "Your sign-in has expired. Go back to your connector and connect again.");

  const params = new URLSearchParams(query);
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);

  // Which company this connection is for: the one chosen in the previous step.
  const companies = await auth.api.listOrganizations({ headers: request.headers });
  const company = companies.find((c) => c.id === session.session.activeOrganizationId);
  if (!company) return message(403, "Choose a company", "Go back to your connector and connect again to choose a company.");

  // Whatever the client says about itself is only a claim. Anyone can register
  // a client with any name, so the name is shown as what it says, next to the
  // address it really comes from.
  let clientName = "";
  try {
    const client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    clientName = typeof client?.client_name === "string" ? client.client_name : "";
  } catch {
    return message(404, "Unknown app", "The app asking to connect could not be found. Go back and try again.");
  }

  const scopeItems = scopes.map((scope) => `<li>${esc(SCOPE_TEXT[scope] ?? scope)}</li>`).join("");
  return page(
    "Approve connection",
    `<h1>Approve this connection?</h1>
<p><strong>${esc(clientName || hostOf(clientId))}</strong> wants to use Stockroom's inventory assistant for <strong>${esc(company.name)}</strong>.</p>
<dl>
  <dt>The app says it is</dt><dd>${esc(clientName || "(no name given)")}</dd>
  <dt>It identifies itself at</dt><dd>${esc(hostOf(clientId))}</dd>
  <dt>After you approve, you return to</dt><dd>${esc(hostOf(redirectUri))}</dd>
</dl>
<p>It will be able to:</p>
<ul>${scopeItems}<li>Read ${esc(company.name)}'s inventory data</li></ul>
<form data-oauth-query="${esc(query)}">
  <div class="row"><button type="button" data-accept="false">Deny</button><button type="button" class="primary" data-accept="true">Approve</button></div>
  <p class="error" role="alert"></p>
</form>`,
    CONSENT_SCRIPT,
  );
}

// ---------- /accept-invitation ----------
//
// Where an invited person joins a company. An manager passes them the link (this
// server sends no email). It is NOT part of the connector's OAuth flow: it is an
// ordinary signed-in page, so it asks the person to sign in (or create an account)
// with the invited address, then to accept. Acceptance is decided on the server
// from the signed-in user's own record: see acceptInvitation in src/members.ts for
// what this does and does not prove.

const INVITATION_ID = /^[A-Za-z0-9-]{8,64}$/;

const ACCEPT_SCRIPT = `
  const form = document.querySelector("form");
  const errorBox = document.querySelector(".error");
  const invitation = form.dataset.invitation;
  async function post(path, body) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong. Try again.");
    return data;
  }
  function busy(on) { form.querySelectorAll("button").forEach((b) => (b.disabled = on)); }
  const signOut = document.getElementById("sign-out");
  if (signOut) signOut.addEventListener("click", async () => {
    busy(true);
    try { await post("/api/auth/sign-out", {}); } catch (error) { /* reload anyway */ }
    window.location.reload();
  });
  const accept = document.getElementById("accept");
  if (accept) form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.textContent = "";
    busy(true);
    try {
      const data = await post("/accept-invitation", { id: invitation });
      document.querySelector("main").innerHTML = "";
      const h = document.createElement("h1"); h.textContent = "You have joined " + data.company;
      const p = document.createElement("p");
      p.textContent = "To use Stockroom for " + data.company + ", disconnect your connector and connect it again, then choose " + data.company + " when asked.";
      document.querySelector("main").append(h, p);
    } catch (error) {
      errorBox.textContent = error.message;
      busy(false);
    }
  });
  const toggle = document.getElementById("toggle");
  if (toggle) {
    let creating = false;
    const nameField = document.getElementById("name-field");
    const submit = document.getElementById("submit");
    toggle.addEventListener("click", () => {
      creating = !creating;
      nameField.hidden = !creating;
      submit.textContent = creating ? "Create account" : "Sign in";
      toggle.textContent = creating ? "I already have an account" : "Create an account";
      errorBox.textContent = "";
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      errorBox.textContent = "";
      busy(true);
      try {
        const email = form.elements.email.value;
        const password = form.elements.password.value;
        if (creating) await post("/api/auth/sign-up/email", { email, password, name: form.elements.name.value || email.split("@")[0] });
        else await post("/api/auth/sign-in/email", { email, password });
        window.location.reload();
      } catch (error) {
        errorBox.textContent = error.message;
        busy(false);
      }
    });
  }
`;

const NOT_VALID_TEXT = "This invitation is not valid for your account. It may have expired or been used, or it was sent to a different email address. Sign in with the address that was invited, or ask a manager for a new invitation.";

async function acceptInvitationPage(auth: Auth, request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!INVITATION_ID.test(id)) {
    return message(400, "Invitation link", "This link is not complete. Ask the manager who invited you to send it again.");
  }

  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    // Nothing about the invitation is shown until the person has signed in.
    return page(
      "Accept your invitation",
      `<h1>Accept your invitation</h1>
<p class="muted">Sign in, or create an account, with the email address you were invited at.</p>
<form data-invitation="${esc(id)}">
  <div id="name-field" hidden><label for="name">Your name</label><input id="name" name="name" type="text" autocomplete="name"></div>
  <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
  <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="12" required>
  <p class="muted">At least 12 characters when you create an account.</p>
  <div class="row"><button id="submit" class="primary" type="submit">Sign in</button></div>
  <p><button id="toggle" class="link" type="button">Create an account</button></p>
  <p class="error" role="alert"></p>
</form>`,
      ACCEPT_SCRIPT,
    );
  }

  const invitation = await previewInvitation(session.user, id);
  if (!invitation) {
    return page(
      "Invitation not valid",
      `<h1>Invitation not valid</h1>
<p>${esc(NOT_VALID_TEXT)}</p>
<p class="muted">Signed in as ${esc(session.user.email)}.</p>
<form data-invitation="${esc(id)}">
  <div class="row"><button id="sign-out" type="button">Sign out</button></div>
  <p class="error" role="alert"></p>
</form>`,
      ACCEPT_SCRIPT,
    );
  }
  return page(
    "Accept your invitation",
    `<h1>Join ${esc(invitation.companyName)}?</h1>
<p>You were invited to <strong>${esc(invitation.companyName)}</strong> as ${esc(invitation.role === "manager" ? "a manager" : "a staff member")}.</p>
<p class="muted">Signed in as ${esc(session.user.email)}.</p>
<form data-invitation="${esc(id)}">
  <div class="row"><button id="accept" class="primary" type="submit">Accept</button></div>
  <p class="error" role="alert"></p>
</form>`,
    ACCEPT_SCRIPT,
  );
}

const json = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

// POST /accept-invitation { id }. Needs the person's browser session, a JSON body,
// and a request that came from this server's own pages.
async function handleAccept(auth: Auth, request: Request, env: Env): Promise<Response> {
  if (request.headers.get("origin") !== new URL(env.BETTER_AUTH_URL).origin) {
    return json(403, { message: "This request did not come from the invitation page." });
  }
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return json(415, { message: "Send JSON." });
  }
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return json(401, { message: "Sign in first." });

  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof body?.id === "string" ? body.id : "";
  if (!INVITATION_ID.test(id)) return json(400, { message: "This invitation link is not complete." });

  // The email comes from the user's record on the server, never from the request.
  const result = await acceptInvitation({ id: session.user.id, email: session.user.email }, id);
  if (!result.ok) return json(403, { message: NOT_VALID_TEXT });
  return json(200, { ok: true, company: result.companyName, role: result.role });
}

// ---------- routing ----------

export async function handlePage(request: Request, env: Env): Promise<Response> {
  const auth = createAuthFromEnv(env);
  const { pathname } = new URL(request.url);
  if (pathname === "/accept-invitation") {
    return request.method === "POST" ? handleAccept(auth, request, env) : acceptInvitationPage(auth, request);
  }
  if (pathname === "/sign-in") return signInPage(auth, request);
  if (pathname === "/select-company") return selectCompanyPage(auth, request);
  return consentPage(auth, request);
}
