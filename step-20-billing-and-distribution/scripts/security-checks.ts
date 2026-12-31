import type { Client } from "pg";
import { CONNECTOR_ROLE } from "./role-checks.ts";

// The gaps row-level security leaves (book lesson 19.10), as questions put to
// Postgres's own catalog. The tests and `npm run db:check` use this one file, so a
// real Neon branch is judged by exactly the rules the tests enforce.
//
// An empty list means nothing is wrong. Each problem says what, where and why.

// The schemas that hold business data.
const BUSINESS_SCHEMAS = ["public", "staging"];

// "Every table the connector can touch must be tenant-scoped" is the rule behind
// most of these checks, so first find those tables.
async function connectorTables(client: Client): Promise<{ qualified: string; oid: string; hasOrgId: boolean; rls: boolean; forced: boolean }[]> {
  const { rows } = await client.query(
    `SELECT n.nspname || '.' || c.relname AS qualified, c.oid::text AS oid,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org_id,
            c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p')
        AND (has_table_privilege($2, c.oid, 'SELECT') OR has_table_privilege($2, c.oid, 'INSERT')
          OR has_table_privilege($2, c.oid, 'UPDATE') OR has_table_privilege($2, c.oid, 'DELETE'))
      ORDER BY 1`,
    [BUSINESS_SCHEMAS, CONNECTOR_ROLE],
  );
  return rows.map((r) => ({ qualified: r.qualified, oid: r.oid, hasOrgId: r.has_org_id, rls: r.rls, forced: r.forced }));
}

const BILLING_LOOKUP_COLUMNS: Record<string, string> = {
  "public.checkout_sessions": "session_id",
  "public.company_plans": "stripe_subscription_id",
};

export async function securityProblems(client: Client): Promise<string[]> {
  const problems: string[] = [];

  // 1. Every table the connector can touch has the company in it, row-level security
  //    on and FORCED, and a policy whose USING and WITH CHECK both compare it with
  //    the setting the Worker makes.
  for (const table of await connectorTables(client)) {
    if (!table.hasOrgId) {
      problems.push(`${table.qualified}: the connector can use it, but it has no org_id column, so no policy can protect it`);
      continue;
    }
    if (!table.rls) problems.push(`${table.qualified}: row-level security is not enabled`);
    if (!table.forced) problems.push(`${table.qualified}: row-level security is not FORCED, so the table's owner skips it`);

    const { rows: policies } = await client.query(
      `SELECT p.polname, p.polcmd, p.polpermissive, (p.polroles = '{0}') AS for_all_roles,
              (p.polroles = ARRAY[(SELECT c.relowner FROM pg_class c WHERE c.oid = p.polrelid)]) AS owner_only,
              pg_get_expr(p.polqual, p.polrelid) AS using_expr,
              pg_get_expr(p.polwithcheck, p.polrelid) AS check_expr
         FROM pg_policy p WHERE p.polrelid = $1::text::oid`,
      [table.oid],
    );
    if (table.rls && policies.length === 0) problems.push(`${table.qualified}: row-level security is on but there is no policy, so nothing is ever visible`);
    for (const policy of policies) {
      const label = `${table.qualified}, policy ${policy.polname}`;
      // Step 20: the webhook lookup's policy. SELECT only, for the owner only (never the
      // connector), and only the row that matches one exact Stripe reference.
      const lookupColumn = BILLING_LOOKUP_COLUMNS[table.qualified];
      if (
        lookupColumn && policy.polname === "billing_lookup" && policy.polcmd === "r" && policy.owner_only &&
        policy.using_expr === `(${lookupColumn} = current_setting('app.billing_reference'::text, true))`
      ) continue;
      // Every policy must tie the row to the company setting, in BOTH directions.
      const tied = (expression: string | null) => expression !== null && /org_id/.test(expression) && /app\.tenant_id/.test(expression);
      if (!tied(policy.using_expr)) problems.push(`${label}: USING does not compare org_id with app.tenant_id (it is ${policy.using_expr ?? "missing"})`);
      if (policy.check_expr === null) problems.push(`${label}: no WITH CHECK, which is safe only because USING is reused. Spell it out`);
      else if (!tied(policy.check_expr)) problems.push(`${label}: WITH CHECK does not compare org_id with app.tenant_id (it is ${policy.check_expr}), so a company may write rows for another`);
      if (!policy.polpermissive) problems.push(`${label}: a restrictive policy is not expected here`);
      if (policy.polcmd !== "*") problems.push(`${label}: it covers only some commands (${policy.polcmd}), so the others are unprotected`);
      if (!policy.for_all_roles) problems.push(`${label}: it names roles, so the table's owner is not covered by it`);
    }
  }

  // 2. No SECURITY DEFINER function: it runs with its OWNER's rights, which are
  //    not limited by the caller's company, so it is a way around the policies.
  //    The one exception (step 20) is the narrow webhook lookup that resolves a
  //    Stripe Checkout session ID to one company; it is allowed only with its
  //    fixed search_path, the connector-role check in its body and a single argument.
  const { rows: definers } = await client.query(
    `SELECT n.nspname || '.' || p.proname AS fn, p.pronargs, p.proconfig, pg_get_functiondef(p.oid) AS def
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname = ANY($1) ORDER BY 1`,
    [BUSINESS_SCHEMAS],
  );
  for (const row of definers) {
    const narrow =
      row.fn === "public.lookup_checkout_company" &&
      row.pronargs === 1 &&
      (row.proconfig ?? []).includes("search_path=pg_catalog, public") &&
      /session_user\s*<>\s*'stockroom_app'/.test(row.def) &&
      /LIMIT\s+1/i.test(row.def);
    if (!narrow) problems.push(`${row.fn}: a SECURITY DEFINER function runs with its owner's rights and can read around row-level security`);
  }

  // 3. A view reads its tables as the view's OWNER unless it is security_invoker,
  //    and the owner may skip every policy (on Neon, neondb_owner has BYPASSRLS).
  //    A materialized view is a stored copy of the rows with no policy at all.
  const { rows: relations } = await client.query(
    `SELECT n.nspname || '.' || c.relname AS name, c.relkind,
            COALESCE(c.reloptions::text[] && ARRAY['security_invoker=true', 'security_invoker=on'], false) AS invoker,
            has_table_privilege($2, c.oid, 'SELECT') AS connector_reads
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('v', 'm') ORDER BY 1`,
    [BUSINESS_SCHEMAS, CONNECTOR_ROLE],
  );
  for (const rel of relations) {
    if (!rel.connector_reads) continue;
    if (rel.relkind === "m") problems.push(`${rel.name}: the connector can read a materialized view, which has no row-level security and holds every company's rows`);
    else if (!rel.invoker) problems.push(`${rel.name}: the connector can read a view that is not security_invoker, so it reads as the view's owner and skips the policies`);
  }

  // 4. TRUNCATE empties a whole table and row-level security does not apply to it.
  //    No role that can reach the data may hold it: not the connector, not the
  //    table's owner, not PUBLIC. (Superusers always can; that is not a grant.)
  const { rows: truncators } = await client.query(
    `SELECT n.nspname || '.' || c.relname AS tbl,
            has_table_privilege($2, c.oid, 'TRUNCATE') AS connector,
            has_table_privilege(c.relowner, c.oid, 'TRUNCATE') AS owner,
            EXISTS (SELECT 1 FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'TRUNCATE') AS public_can
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_roles o ON o.oid = c.relowner
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND NOT o.rolsuper
      ORDER BY 1`,
    [BUSINESS_SCHEMAS, CONNECTOR_ROLE],
  );
  for (const row of truncators) {
    if (row.connector) problems.push(`${row.tbl}: the connector may TRUNCATE it`);
    if (row.owner) problems.push(`${row.tbl}: the owner may TRUNCATE it, and row-level security does not stop TRUNCATE`);
    if (row.public_can) problems.push(`${row.tbl}: PUBLIC may TRUNCATE it`);
  }

  return problems;
}
