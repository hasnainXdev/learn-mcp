import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

// Better Auth's CIMD plugin needs a transport for fetching a client's metadata
// document (the URL a client such as ChatGPT uses as its client_id) and its
// jwks_uri. The ready-made one is Node-only, so this is the Workers version.
//
// What it can and cannot promise: a Worker cannot pin the IP address a hostname
// resolved to, so it cannot meet Better Auth's "resolve once, then connect only
// to that address" rule. What it does instead:
// - HTTPS only, on port 443, no credentials in the URL
// - no IP addresses and no internal-looking names (a real, public hostname only)
// - GET and HEAD only
// - never follows a redirect: every 3xx answer is refused (301, 302, 303, 307
//   and 308, and also 300 and 305), except 304 Not Modified, which is let
//   through because the plugin revalidates a cached document with If-None-Match
// - sends no cookies or credentials, whatever the caller put in the headers
// - a 5 second limit, on top of the plugin's own size and time limits
// This is a reduction of the risk, not a guarantee. A public name can still be
// pointed at a private address by whoever owns it, and a Worker cannot check
// that. We rely on Cloudflare not routing a Worker's requests to private
// networks, which we have not tested ourselves.

const TIMEOUT_MS = 5_000;
const ALLOWED_METHODS = new Set(["GET", "HEAD"]);

// Names that point inside a network rather than at a public site.
const INTERNAL_SUFFIXES = [".local", ".localhost", ".internal", ".intranet", ".lan", ".home"];

function refuse(reason: string): never {
  throw new Error(`Client metadata fetch refused: ${reason}.`);
}

// Throws unless the URL is one we are willing to fetch a client's metadata from.
export function assertFetchableMetadataUrl(input: URL): void {
  if (input.protocol !== "https:") refuse("the URL must use https");
  if (input.username || input.password) refuse("the URL must not contain credentials");
  if (input.port && input.port !== "443") refuse("the URL must use port 443");

  // "localhost." (with a final dot) is the same name as "localhost".
  const host = input.hostname.toLowerCase().replace(/\.+$/, "");
  // IPv6 literals are bracketed; IPv4 literals (and odd forms such as
  // 0x7f.1 or a bare integer) have no letters outside the hex range or no dot.
  const looksLikeIp =
    host.startsWith("[") || /^[0-9.]+$/.test(host) || /^0x[0-9a-f.]+$/i.test(host);
  if (looksLikeIp) refuse("the URL must use a hostname, not an IP address");
  if (!host.includes(".")) refuse("the hostname must be a public domain name");
  if (INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    refuse("the hostname looks like an internal name");
  }
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  assertFetchableMetadataUrl(new URL(request.url));
  if (!ALLOWED_METHODS.has(request.method)) refuse(`method ${request.method} is not allowed`);
  // A metadata document is public. Never send anything that identifies a person
  // or this server to an address a client chose.
  for (const name of ["authorization", "cookie", "proxy-authorization"]) request.headers.delete(name);

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;

  // "manual" returns a redirect as a response instead of following it.
  const response = await fetch(request, { redirect: "manual", signal });

  // 304 is the one 3xx that is not a redirect: it means "your cached copy is current".
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    // Drop the body so the redirect target is never read.
    await response.body?.cancel();
    refuse(`the server answered with redirect ${response.status}`);
  }
  return response;
};
