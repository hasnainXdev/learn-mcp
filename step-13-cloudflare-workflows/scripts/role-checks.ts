import type { Client } from "pg";

// What makes the connector role safe, as facts read from Postgres's own catalog.
// The tests and `npm run db:check` use this one file, so a branch on Neon is
// judged by exactly the rules the tests enforce.

export const CONNECTOR_ROLE = "stockroom_app";

export interface RoleFacts {
  exists: boolean;
  canLogin: boolean;
  superuser: boolean;
  // A role with this attribute skips every row-level security policy.
  bypassRls: boolean;
  createRole: boolean;
  createDb: boolean;
  replication: boolean;
  // Roles whose rights this role inherits (a console-made role would be in neon_superuser).
  memberOf: string[];
  ownedObjects: number;
}

export async function readRoleFacts(client: Client, role: string = CONNECTOR_ROLE): Promise<RoleFacts> {
  const { rows } = await client.query(
    `SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication,
            COALESCE((SELECT array_agg(g.rolname::text ORDER BY g.rolname)
                      FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
                      WHERE m.member = r.oid), '{}') AS member_of,
            (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid)::int
          + (SELECT count(*) FROM pg_namespace n WHERE n.nspowner = r.oid)::int
          + (SELECT count(*) FROM pg_database d WHERE d.datdba = r.oid)::int AS owned
       FROM pg_roles r WHERE r.rolname = $1`,
    [role],
  );
  if (rows.length === 0) {
    return { exists: false, canLogin: false, superuser: false, bypassRls: false, createRole: false, createDb: false, replication: false, memberOf: [], ownedObjects: 0 };
  }
  const row = rows[0];
  return {
    exists: true,
    canLogin: row.rolcanlogin,
    superuser: row.rolsuper,
    bypassRls: row.rolbypassrls,
    createRole: row.rolcreaterole,
    createDb: row.rolcreatedb,
    replication: row.rolreplication,
    memberOf: row.member_of,
    ownedObjects: row.owned,
  };
}

// What is wrong with the role, in words. An empty list means it is safe.
export function roleProblems(facts: RoleFacts): string[] {
  if (!facts.exists) return [`Role ${CONNECTOR_ROLE} does not exist. Run the migrations first.`];
  const problems: string[] = [];
  if (!facts.canLogin) problems.push("it cannot log in");
  if (facts.superuser) problems.push("it is a superuser");
  if (facts.bypassRls) problems.push("it has BYPASSRLS, so it would skip every row-level security policy");
  if (facts.createRole) problems.push("it has CREATEROLE");
  if (facts.createDb) problems.push("it has CREATEDB");
  if (facts.replication) problems.push("it has REPLICATION");
  if (facts.memberOf.length > 0) problems.push(`it is a member of ${facts.memberOf.join(", ")} and inherits their rights`);
  if (facts.ownedObjects > 0) problems.push(`it owns ${facts.ownedObjects} object(s), and an owner can change them`);
  return problems;
}
