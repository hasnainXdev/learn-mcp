import type { Client } from "pg";
import type { CreatedOrder } from "../sales/create-order";
import type { EventName } from "./types";

// Writing an event. Called from createOrder, INSIDE the order's transaction (the transactional
// outbox): the event and the order are saved together or not at all. The same transaction also
// makes one delivery row for each active webhook subscription of the company, so the fan-out is
// decided at the moment of the change and a later subscriber never receives an old event.
//
// It only ever uses the client it is given, so it runs under the caller's tenant setting and
// row-level security, and it never reads another company's rows.
async function emit(client: Client, orgId: string, name: EventName, data: Record<string, unknown>, dedupeKey?: string): Promise<boolean> {
  const eventId = `evt_${crypto.randomUUID()}`;
  // ON CONFLICT DO NOTHING: an event with the same dedupe key already exists (the threshold fires once).
  const inserted = await client.query<{ seq: string }>(
    "INSERT INTO event_outbox (org_id, event_id, name, dedupe_key, data) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT DO NOTHING RETURNING seq::text AS seq",
    [orgId, eventId, name, dedupeKey ?? null, JSON.stringify(data)],
  );
  const seq = inserted.rows[0]?.seq;
  if (!seq) return false;
  await client.query(
    `INSERT INTO event_deliveries (org_id, seq, sub_id)
     SELECT org_id, $2::bigint, sub_id FROM event_subscriptions WHERE org_id = $1 AND name = $3 AND expires_at > now()`,
    [orgId, seq, name],
  );
  return true;
}

export async function emitOrderEvents(client: Client, orgId: string, order: CreatedOrder): Promise<void> {
  await emit(client, orgId, "order.created", {
    order_id: order.order_id,
    order_date: order.order_date,
    customer: order.customer,
    units: order.units,
    total: order.total,
  });
  await emitThresholdIfCrossed(client, orgId, order);
}

// Fires when THIS order took its month's total to the threshold or past it. The dedupe key holds
// the month and the threshold, so the event happens once however many orders follow, and again if
// the company raises its threshold and the month crosses the new one.
async function emitThresholdIfCrossed(client: Client, orgId: string, order: CreatedOrder): Promise<void> {
  const settings = await client.query<{ threshold: number }>("SELECT sales_threshold::float8 AS threshold FROM company_settings WHERE org_id = $1", [orgId]);
  const threshold = settings.rows[0]?.threshold;
  if (threshold === undefined || threshold <= 0) return;

  const month = order.order_date.slice(0, 7);
  const sum = await client.query<{ total: number }>(
    `SELECT COALESCE(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS total
       FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`,
    [orgId, `${month}-01`],
  );
  const total = sum.rows[0].total;
  if (total >= threshold && total - order.total < threshold) {
    await emit(client, orgId, "sales.threshold_reached", { month, total, threshold }, `threshold:${month}:${threshold}`);
  }
}
