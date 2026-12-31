import { env } from "cloudflare:workers";
import type { PaidPlanId } from "./plans";

// Stripe's REST API through fetch (no SDK dependency). Only this file reads
// STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET (rule R16 in ARCHITECTURE.md).
// Price IDs are public configuration in wrangler vars, named by plan.

const API = "https://api.stripe.com/v1";
const TOLERANCE_SECONDS = 300;

export type StripeSecrets = {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
};

function secrets(): StripeSecrets {
  return env as StripeSecrets;
}

export function priceIdFor(plan: PaidPlanId): string {
  const id = plan === "pro" ? secrets().STRIPE_PRICE_PRO : secrets().STRIPE_PRICE_TEAM;
  if (!id) throw new Error(`Stripe price ID for ${plan} is not configured`);
  return id;
}

export async function stripePost(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  const key = secrets().STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe secret key is not configured");
  const body = new URLSearchParams(form).toString();
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });
  const json = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    const err = json.error as { message?: string } | undefined;
    throw new Error(`Stripe ${response.status}: ${err?.message ?? "request failed"}`);
  }
  return json;
}

// Ends a subscription that a newer one replaced, so a company is never billed twice.
export async function cancelSubscription(id: string): Promise<void> {
  const key = secrets().STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe secret key is not configured");
  const response = await fetch(`${API}/subscriptions/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) throw new Error(`Stripe ${response.status}: could not cancel the old subscription`);
}

// orgId and userId travel only as metadata/reference from the server; the webhook
// resolves the company from its own checkout_sessions row, never from what Stripe echoes.
export async function createCheckoutSession(args: {
  orgId: string;
  userId: string;
  plan: PaidPlanId;
  origin: string;
}): Promise<{ id: string; url: string }> {
  const session = await stripePost("/checkout/sessions", {
    mode: "subscription",
    "line_items[0][price]": priceIdFor(args.plan),
    "line_items[0][quantity]": "1",
    client_reference_id: args.orgId,
    "metadata[org_id]": args.orgId,
    "metadata[plan]": args.plan,
    "subscription_data[metadata][org_id]": args.orgId,
    success_url: `${args.origin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${args.origin}/?checkout=cancel`,
  });
  return { id: String(session.id), url: String(session.url) };
}

// Verify Stripe's signature: t=<unix>,v1=<hmac sha256 of `${t}.${payload}`>.
// Constant-time compare and a five-minute tolerance stop forged or replayed events.
export async function verifyStripeSignature(payload: string, header: string | null): Promise<boolean> {
  const secret = secrets().STRIPE_WEBHOOK_SECRET;
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim());
  const timestamp = parts.find((p) => p.startsWith("t="))?.slice(2);
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  let matched = false;
  for (const sig of signatures) {
    if (sig.length !== expected.length) continue;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff === 0) matched = true;
  }
  return matched;
}
