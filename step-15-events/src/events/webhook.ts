import { env } from "cloudflare:workers";

// Everything about calling a client's webhook safely.

// ---- 1. Which addresses we will call --------------------------------------------------------
// The subscriber names the URL, so the URL is untrusted input: a server that POSTs wherever it
// is told can be aimed at its own internal network (SSRF). Cloudflare's network will not let a
// Worker reach private addresses, but this server does not rely on that: it checks every URL
// itself, when the subscription is made and again before each call.
//   - https only, on the default port, with no username or password in it;
//   - no IP address at all (v4 or v6), because an address in a URL is how a private one is named;
//   - no "localhost", no single-word host, and none of the suffixes used for private names.
// A public NAME that is made to point at a private address cannot be caught without a DNS lookup
// (which a Worker cannot do cheaply); the no-redirect rule below and the platform cover that case.
const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".lan", ".home", ".corp", ".intranet", ".private", ".test", ".example", ".invalid"];

export function callbackProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "The callback URL is not a valid URL.";
  }
  if (url.protocol !== "https:") return "The callback URL must use https.";
  if (url.username || url.password) return "The callback URL must not contain a username or password.";
  if (url.port !== "" && url.port !== "443") return "The callback URL must use the default https port.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || host.includes(":")) return "The callback URL must name a public host, not an IP address.";
  if (!host.includes(".")) return "The callback URL must name a public host with a domain.";
  if (host === "localhost" || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "The callback URL must name a public host, not a local or private one.";
  if (raw.length > 500) return "The callback URL is too long (500 characters at most).";
  return undefined;
}

// ---- 2. Signing (Standard Webhooks) ---------------------------------------------------------
// webhook-signature: "v1," + base64( HMAC-SHA256( key, "<id>.<timestamp>.<body>" ) ), where the key
// is the base64 part of the whsec_ secret. The receiver checks it and the timestamp, and uses
// webhook-id (the event id) to ignore a copy it has already handled.
export const SECRET_PATTERN = /^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/;

const b64 = {
  encode: (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)),
  decode: (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
};

export async function signatureFor(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", b64.decode(secret.slice("whsec_".length)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${b64.encode(new Uint8Array(mac))}`;
}

// ---- 3. Keeping the secret ------------------------------------------------------------------
// The signing secret must be readable by the server to sign, so it cannot be hashed; it is
// encrypted (AES-GCM) with a key made from the Worker's own secret, and is never returned by any
// tool or method. A copy of the database alone does not reveal it.
async function storageKey(): Promise<CryptoKey> {
  const material = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`event-secrets:${env.BETTER_AUTH_SECRET}`));
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealSecret(secret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await storageKey(), new TextEncoder().encode(secret)));
  return b64.encode(new Uint8Array([...iv, ...sealed]));
}

export async function openSecret(stored: string): Promise<string> {
  const bytes = b64.decode(stored);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await storageKey(), bytes.slice(12));
  return new TextDecoder().decode(plain);
}

// ---- 4. Calling the webhook -----------------------------------------------------------------
export type Failure = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";
export type PostResult = { ok: true; body: string } | { ok: false; reason: Failure };

// One POST, signed. Redirects are NOT followed (a redirect could send the signed body, or a request, to
// an address we never checked), and the wait is short so a slow client cannot hold the queue.
export async function postSigned(url: string, id: string, body: string, secret: string): Promise<PostResult> {
  if (callbackProblem(url)) return { ok: false, reason: "connection_refused" };
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": await signatureFor(secret, id, timestamp, body),
      },
      body,
    });
    const text = (await response.text()).slice(0, 2000);
    if (response.status >= 200 && response.status < 300) return { ok: true, body: text };
    return { ok: false, reason: response.status >= 500 ? "http_5xx" : "http_4xx" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return { ok: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused" };
  }
}

// Before a subscription is saved the endpoint must prove it is the subscriber's: it is sent a random
// challenge, signed with the secret, and must answer 2xx with the challenge in the body.
export async function verifyEndpoint(url: string, secret: string): Promise<Failure | undefined> {
  const challenge = crypto.randomUUID();
  const result = await postSigned(url, `msg_verify_${challenge}`, JSON.stringify({ type: "verification", challenge }), secret);
  if (!result.ok) return result.reason;
  return result.body.includes(challenge) ? undefined : "challenge_failed";
}
