import { env } from "cloudflare:workers";
import { roleOf, type Role } from "./identity";

// The people in one company, read from Better Auth's tables in D1 (the "member"
// table says who belongs to which company and with what role, the "user" table
// holds their names). The company always comes from the verified identity and
// is passed to SQL as a bound value, never put into the query text.

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: Role;
  // When they joined, as an ISO 8601 string.
  joinedAt: string;
}

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string | number;
}

// D1 gives back whatever Better Auth stored: an ISO string, or a number of
// milliseconds. Either way the caller gets an ISO string.
function toIso(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export async function listMembers(
  orgId: string,
  limit: number,
  offset: number,
): Promise<{ members: CompanyMember[]; total: number }> {
  const [page, count] = await env.DB.batch([
    env.DB.prepare(
      `select u.id as userId, u.name as name, u.email as email, m.role as role, m.createdAt as joinedAt
         from member m join "user" u on u.id = m.userId
        where m.organizationId = ?1
        order by m.createdAt, u.id
        limit ?2 offset ?3`,
    ).bind(orgId, limit, offset),
    env.DB.prepare("select count(*) as total from member where organizationId = ?1").bind(orgId),
  ]);

  const members = ((page?.results ?? []) as unknown as MemberRow[]).flatMap((row) => {
    const role = roleOf(row.role);
    // A row with a role we do not know is left out rather than guessed at.
    return role
      ? [{ userId: row.userId, name: row.name, email: row.email, role, joinedAt: toIso(row.joinedAt) }]
      : [];
  });
  const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  return { members, total };
}
