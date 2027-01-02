// How the company reaches the database, in one place, with no imports, so the
// Worker (src/db.ts) and the command-line scripts (seed, tests) set it the same way.
//
// Row-level security policies on every business table read this setting:
//   USING (org_id = current_setting('app.tenant_id', true))
// so a query sees, and may write, only the rows of the company set here. If no
// company is set the setting is NULL, "org_id = NULL" is never true, and the
// query sees nothing: the database fails closed.
//
// The third argument, true, makes the setting last until the END OF THE
// TRANSACTION and no longer ("is_local"). That is what makes it safe behind a
// connection pool (Hyperdrive): the connection goes back to the pool with the
// company already forgotten, so the next request cannot inherit it. A setting
// made with false would stay on the connection and could be read by whoever
// borrows it next (book lesson 19.9). The company is a bound parameter, never
// pasted into the SQL.
export const TENANT_SETTING = "app.tenant_id";
export const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1::text, true)";

// ---------------------------------------------------------------------------
// Tenant-scoped names. Everything the server stores or sends under a name (a
// KV key, a Durable Object, a queue message, a Workflow run) starts with the
// company, so two companies can never share an entry (book lesson 18.12).
//
// These are the ONLY places such names are built. They take the tenant context
// from the verified identity (src/identity.ts), never an id from tool input.
// The types below are written out by hand, not imported, so this file stays
// import-free; the real Identity has all of these fields and more.

// The same pattern the database enforces on every org_id (migration 0004), so a
// name can never be built from a company id the tables would have refused.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function checkedId(label: string, value: string): string {
  if (!ID_PATTERN.test(value)) throw new Error(`Cannot build a tenant name: ${label} is not a valid id.`);
  return value;
}

// A KV key: org:<orgId>:<part>:<part>... For example tenantKey(ctx, "settings")
// is "org:acme-1:settings". A part may not be empty or contain ":" (the
// separator), so ("a:b") and ("a", "b") can never produce the same key.
export function tenantKey(ctx: { orgId: string }, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("Cannot build a tenant key without a name after the company.");
  for (const part of parts) {
    if (part === "" || part.includes(":")) {
      throw new Error("Cannot build a tenant key: each part must be non-empty and must not contain ':'.");
    }
  }
  return ["org", checkedId("the company", ctx.orgId), ...parts].join(":");
}

// A Durable Object name. State that belongs to one person (drafts, rate limits)
// is org:<orgId>:user:<userId>. State shared by a whole company (a quota) is
// org:<orgId> alone, asked for with "company". Never build one from tool input.
export function tenantObjectName(ctx: { orgId: string; userId: string }, scope: "user" | "company" = "user"): string {
  const org = `org:${checkedId("the company", ctx.orgId)}`;
  return scope === "company" ? org : `${org}:user:${checkedId("the user", ctx.userId)}`;
}

// What every queue message, Workflow run, task and event carries, so the handler
// can re-check the company and the person before it touches any data
// (AGENTS.md, "Background work" and "Authority at run time").
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function tenantEnvelope(ctx: { orgId: string; userId: string; requestId: string }): TenantEnvelope {
  return {
    orgId: checkedId("the company", ctx.orgId),
    userId: checkedId("the user", ctx.userId),
    requestId: ctx.requestId,
  };
}

