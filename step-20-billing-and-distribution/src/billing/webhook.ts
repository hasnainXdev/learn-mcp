import { z } from "zod";
import { lookupBillingCompany } from "../db";
import { logFailure } from "../log";
import { applyStripeEvent } from "./store";
import { cancelSubscription, verifyStripeSignature } from "./stripe";

// POST /stripe/webhook: the only place a Stripe signature is verified and the only
// code allowed to change a company's plan without a signed-in person (R17).
// The plan comes from the server's checkout_sessions row, never from Stripe metadata.

const StripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_-]{8,128}$/),
  type: z.string().max(100),
  created: z.number().int().nonnegative(),
  data: z.object({
    object: z
      .object({
        id: z.string().min(3).max(200),
        customer: z.string().max(128).nullish(),
        subscription: z.string().max(128).nullish(),
        status: z.string().max(64).nullish(),
        payment_status: z.string().max(64).nullish(),
      })
      .passthrough(),
  }),
});

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "POST required" }, { status: 405 });
  const payload = await request.text();
  const signature = request.headers.get("Stripe-Signature");
  if (!(await verifyStripeSignature(payload, signature))) {
    return Response.json({ error: "Invalid Stripe signature" }, { status: 400 });
  }

  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return Response.json({ error: "Not JSON" }, { status: 400 });
  }
  const parsed = StripeEvent.safeParse(body);
  if (!parsed.success) return Response.json({ error: "Unsupported Stripe event" }, { status: 400 });
  const event = parsed.data;
  const object = event.data.object;

  const completed = event.type === "checkout.session.completed" && object.payment_status !== "unpaid";
  const paidLater = event.type === "checkout.session.async_payment_succeeded";
  const ended =
    event.type === "customer.subscription.deleted" ||
    (event.type === "customer.subscription.updated" && ["canceled", "unpaid", "incomplete_expired"].includes(object.status ?? ""));
  // Anything else changes no plan. Answer 200 so Stripe does not send it again.
  if (!completed && !paidLater && !ended) return Response.json({ received: true, outcome: "ignored" });

  const found = await lookupBillingCompany(object.id);
  if (!found) {
    // A cancellation can arrive before the checkout that created its subscription. Ask
    // Stripe to retry it, or the older checkout would leave the company on a paid plan.
    return Response.json({ received: false, outcome: "unknown_reference" }, { status: ended ? 503 : 200 });
  }

  let replaced: string | null = null;
  const outcome = await applyStripeEvent(found.org_id, event.id, event.created, async (client) => {
    if (ended) {
      await client.query(
        "UPDATE company_plans SET status = 'canceled', last_event_created = $2, changed_at = now() WHERE org_id = $1 AND stripe_subscription_id = $3",
        [found.org_id, event.created, object.id],
      );
      return;
    }
    const before = await client.query<{ stripe_subscription_id: string | null; status: string }>(
      "SELECT stripe_subscription_id, status FROM company_plans WHERE org_id = $1",
      [found.org_id],
    );
    const old = before.rows[0];
    if (old?.status === "active" && old.stripe_subscription_id !== (object.subscription ?? null)) replaced = old.stripe_subscription_id;
    await client.query(
      `INSERT INTO company_plans
         (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_created)
       VALUES ($1, $2, 'active', $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET
         plan = EXCLUDED.plan,
         status = 'active',
         stripe_customer_id = EXCLUDED.stripe_customer_id,
         stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         last_event_created = EXCLUDED.last_event_created,
         changed_at = now()`,
      [found.org_id, found.plan, object.customer ?? null, object.subscription ?? null, event.created],
    );
  });
  if (outcome === "applied" && replaced) {
    await cancelSubscription(replaced).catch((error) => logFailure("billing: could not cancel a replaced subscription", error));
  }
  return Response.json({ received: true, outcome });
}
