import { forTenant } from "../db";
import type { HasAuthInfo, Identity } from "../identity";
import { encodeCursor, type EventName, type Occurrence } from "./types";

// Reading events, for poll and for list_recent_events. Both read the outbox, so any copy of the
// Worker gives the same answer, and both see only the caller's company (row-level security).
interface Row {
  pos: string;
  event_id: string;
  name: string;
  created_at: string;
  data: Record<string, unknown>;
}

const toOccurrence = (row: Row): Occurrence => ({ eventId: row.event_id, name: row.name, timestamp: row.created_at, data: row.data, cursor: encodeCursor(row.pos) });

// The position is called pos, not seq: ORDER BY seq would sort by the TEXT alias ("999" after "1000"), not the number.
const COLUMNS = `seq::text AS pos, event_id, name, data, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

// The position "now": the newest event of this company, or 0 when there is none.
export async function currentCursor(ctx: HasAuthInfo, caller: Identity): Promise<string> {
  return forTenant(ctx, async (client) => {
    const { rows } = await client.query<{ seq: string }>("SELECT COALESCE(max(seq), 0)::text AS seq FROM event_outbox WHERE org_id = $1", [caller.orgId]);
    return encodeCursor(rows[0].seq);
  });
}

// Events AFTER a position, oldest first, as a poll wants them.
export async function eventsAfter(ctx: HasAuthInfo, caller: Identity, after: number, options: { name?: EventName; limit: number; maxAgeMs?: number }) {
  const rows = await forTenant(ctx, async (client) =>
    (
      await client.query<Row>(
        `SELECT ${COLUMNS} FROM event_outbox
          WHERE org_id = $1 AND seq > $2::bigint AND ($3::text IS NULL OR name = $3)
            AND ($5::bigint IS NULL OR created_at >= now() - ($5::bigint * interval '1 millisecond'))
          ORDER BY seq LIMIT $4`,
        [caller.orgId, after, options.name ?? null, options.limit + 1, options.maxAgeMs ?? null],
      )
    ).rows,
  );
  const page = rows.slice(0, options.limit);
  return { events: page.map(toOccurrence), hasMore: rows.length > options.limit };
}

// The newest events, newest first, for people asking "what happened lately?".
export async function recentEvents(ctx: HasAuthInfo, caller: Identity, options: { name?: EventName; limit: number }) {
  const rows = await forTenant(ctx, async (client) =>
    (
      await client.query<Row>(`SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) ORDER BY seq DESC LIMIT $3`, [caller.orgId, options.name ?? null, options.limit])
    ).rows,
  );
  return rows.map(toOccurrence);
}
