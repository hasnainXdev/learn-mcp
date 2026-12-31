import type { Client } from "pg";
import { forSystemTenant, forTenant } from "../db";
import type { HasAuthInfo } from "../identity";
import { planOf, type PaidPlanId, type PlanId } from "./plans";

// Plans, Checkout sessions and processed Stripe events in Neon (migration 0020).
// Every query for a signed-in call goes through forTenant; the webhook uses the
// narrow lookup in db.ts and then forSystemTenant with the company set.

export interface CompanyPlan {
  plan: PlanId;
  status: "active" | "canceled";
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreated: number;
  changedAt: string;
}

const DEFAULT_PLAN: CompanyPlan = {
  plan: "free",
  status: "active",
  stripeCustomerId: null,
  stripeSubscriptionId: null,
  lastEventCreated: 0,
  changedAt: "",
};

export async function readCompanyPlan(ctx: HasAuthInfo, client?: Client): Promise<CompanyPlan> {
  const query = (c: Client) =>
    c.query<{
      plan: string;
      status: "active" | "canceled";
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      last_event_created: string | number;
      changed_at: Date | string;
    }>("SELECT plan, status, stripe_customer_id, stripe_subscription_id, last_event_created, changed_at FROM company_plans");
  const rows = client
    ? (await query(client)).rows
    : await forTenant(ctx, async (c) => (await query(c)).rows);
  const row = rows[0];
  if (!row) return DEFAULT_PLAN;
  return {
    plan: planOf(row.plan).id,
    status: row.status,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastEventCreated: Number(row.last_event_created),
    changedAt: new Date(row.changed_at).toISOString(),
  };
}

// Called only by request_upgrade after the Stripe Checkout session is created.
export async function recordCheckoutSession(
  ctx: HasAuthInfo,
  orgId: string,
  sessionId: string,
  plan: PaidPlanId,
  createdBy: string,
): Promise<void> {
  await forTenant(
    ctx,
    (client) =>
      client.query("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4)", [
        orgId,
        sessionId,
        plan,
        createdBy,
      ]),
    { write: true },
  );
}

export type EventOutcome = "applied" | "duplicate" | "stale";

// Applies one verified Stripe event exactly once, in the company's transaction.
// An event older than the last change already applied is ignored. `change` is
// handed the client with the company already set, so forced RLS applies.
export async function applyStripeEvent(
  orgId: string,
  eventId: string,
  eventCreated: number,
  change: (client: Client) => Promise<void>,
): Promise<EventOutcome> {
  return forSystemTenant(
    orgId,
    async (client) => {
      // One event at a time per company, so two deliveries cannot both pass the checks.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [orgId]);
      const fresh = await client.query(
        "INSERT INTO processed_stripe_events (org_id, event_id, event_created) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [orgId, eventId, eventCreated],
      );
      if (fresh.rowCount === 0) return "duplicate" as const;

      const current = await client.query<{ last_event_created: string | number }>(
        "SELECT last_event_created FROM company_plans WHERE org_id = $1",
        [orgId],
      );
      if (eventCreated < Number(current.rows[0]?.last_event_created ?? 0)) return "stale" as const;

      await change(client);
      return "applied" as const;
    },
    { write: true },
  );
}

// The plan row's status, read inside an existing background transaction. Used by
// the import consumer and the report Workflow to stop work after a cancellation.
export async function planStatusIn(client: Client, orgId: string): Promise<{ status: "active" | "canceled"; plan: PlanId }> {
  const { rows } = await client.query<{ status: "active" | "canceled"; plan: string }>(
    "SELECT status, plan FROM company_plans",
  );
  return { status: rows[0]?.status ?? "active", plan: planOf(rows[0]?.plan ?? "free").id };
}
