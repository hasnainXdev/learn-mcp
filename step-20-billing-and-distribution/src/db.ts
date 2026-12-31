import { env } from "cloudflare:workers";
import { Client } from "pg";
import { getIdentity, type HasAuthInfo, type Identity, type Tier } from "./identity";
import { describeDatabaseError, logFailure } from "./log";
import { SET_TENANT_SQL, type TenantEnvelope } from "./tenant";
import { connectionStringFor, databaseBindings, isDedicatedBinding, SHARED_DATABASE } from "./tenant-router";
import { toolError } from "./tool-errors";
import { inSpan } from "./observability";

// The only file that imports "pg". Business data lives in Neon Postgres; the
// sign-in data stays in D1 (see auth.ts and members.ts).
//
// The Worker reaches Neon through Hyperdrive, logged in as the connector role
// stockroom_app, which cannot change the schema (see db/migrations/0007_connector_role.sql).
// Most companies are in the shared database (the HYPERDRIVE binding); a company on
// the dedicated tier has its own database behind its own binding. Which one is
// the tenant router's job (src/tenant-router.ts), decided from the tenants table:
// tools never see a tier or a binding.
//
// A Worker cannot keep an open connection between requests, so there is no
// shared Pool: every call opens a Client, uses it and closes it. That is cheap
// because the Client talks to Hyperdrive, and Hyperdrive holds the real
// connections to Neon and lends one for as long as a transaction lasts.
// What that changes for the code: a connection is only yours for one
// transaction, so nothing set with a plain SET survives it. State for a query
// (a timeout, the company) must be set inside the transaction that uses it.
//
// THE RULE: business data is reached only through forTenant() below. It is the
// one place that opens a transaction and sets the company, so row-level security
// always knows whose rows a query may see. withClient is exported for the few
// callers that need a bare connection (the tests, the error-path checks); no tool
// may use it (test/architecture.test.ts fails the build if one does).

// Fail fast instead of leaving the model waiting on a database that is asleep.
const CONNECT_TIMEOUT_MS = 10_000;
// A tool that runs longer than this is almost certainly a wrong query.
const STATEMENT_TIMEOUT_MS = 5_000;

// Kept importable from here: the tests describe errors the way the Worker logs them.
export { describeDatabaseError };

export function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return withClientAt(env.HYPERDRIVE.connectionString, run);
}

// The same, for the database the tenant router chose.
async function withClientAt<T>(connectionString: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // Without this listener a dropped connection is an unhandled "error" event
  // and takes the whole request down. With it, the failure is logged here and
  // the query that was waiting rejects, which the caller turns into a tool error.
  // Only the message is logged: nothing from the connection string.
  client.on("error", (error) => {
    logFailure("postgres: connection error", error);
  });
  await client.connect();
  try {
    return await run(client);
  } finally {
    // Closing can fail if the connection is already gone; that is not worth
    // hiding the real result for.
    await client.end().catch(() => undefined);
  }
}

// Runs `run` for one company, in one transaction, and nothing else may touch
// business data. It:
//   1. reads the company from the VERIFIED identity (ctx), never from an argument,
//   2. opens a transaction (read-only unless asked to write),
//   3. sets the company for that transaction as a bound parameter (see tenant.ts),
//      so row-level security shows `run` only that company's rows,
//   4. runs `run`, then commits; if `run` throws, rolls everything back.
// A tool call is therefore exactly one transaction, which with Hyperdrive is also
// exactly one borrowed connection, and the company is gone when it ends.
//
// Read-only transactions use REPEATABLE READ, so every query in `run` sees the
// same snapshot (compare_designs never compares two different moments), and the
// database itself refuses any write inside them. With { write: true } everything
// `run` writes is saved together or not at all.
export async function forTenant<T>(
  ctx: HasAuthInfo,
  run: (client: Client, caller: Identity) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  const caller = getIdentity(ctx);
  // The router picks the database from the verified identity. Everything below
  // is identical for every tier: the company is set for this transaction, and
  // row-level security is on in the dedicated databases too.
  return inSpan("neon.transaction", { "db.binding": caller.database, "db.write": options.write === true }, () =>
    withClientAt(connectionStringFor(caller.database), (client) => inTenantTransaction(client, caller.orgId, options, (c) => run(c, caller))),
  );
}

// The same transaction for BACKGROUND work, which has no verified request: a queue
// message carries the tenant envelope (orgId, userId, requestId) that the tool put on
// it. The company's database is looked up again here, from the server's own tenants
// table, so the message never says which database to use. The company is then set for
// the transaction exactly as forTenant does it, so row-level security applies to the
// consumer too. The handler must still check the person's CURRENT membership before it
// writes (AGENTS.md, "Authority at run time"); this function only scopes the data.
export async function forEnvelope<T>(
  envelope: TenantEnvelope,
  run: (client: Client) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  const { database } = await lookupTenant(envelope.orgId);
  return inSpan("neon.transaction", { "db.binding": database, "db.write": options.write === true, "db.background": true }, () =>
    withClientAt(connectionStringFor(database), (client) => inTenantTransaction(client, envelope.orgId, options, run)),
  );
}

// The same transaction for a Stripe webhook, which has no signed-in person but has
// learned the company from the one narrow lookup below. The company is still set with
// the step 6 helper, so row-level security applies to every write the webhook makes.
export async function forSystemTenant<T>(
  orgId: string,
  run: (client: Client) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  const { database } = await lookupTenant(orgId);
  return inSpan("neon.transaction", { "db.binding": database, "db.write": options.write === true, "db.webhook": true }, () =>
    withClientAt(connectionStringFor(database), (client) => inTenantTransaction(client, orgId, options, run)),
  );
}

// The one narrow lookup that resolves a Stripe cs_... or sub_... reference to its
// company. It is the documented exception in ARCHITECTURE.md: the function checks
// current_user and returns at most one row, and no tool can call it because only
// src/db.ts imports the driver.
export async function lookupBillingCompany(reference: string): Promise<{ org_id: string; plan: string } | undefined> {
  return inSpan("billing.lookup", {}, async () => {
    for (const binding of databaseBindings()) {
      const row = await withClientAt(connectionStringFor(binding), async (client) => {
        const { rows } = await client.query<{ org_id: string; plan: string }>(
          "SELECT org_id, plan FROM public.lookup_checkout_company($1)",
          [reference],
        );
        return rows[0];
      });
      if (row) return row;
    }
    return undefined;
  });
}

// The one place a transaction is opened and the company set (see the rule above).
async function inTenantTransaction<T>(
  client: Client,
  orgId: string,
  options: { write?: boolean },
  run: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
  try {
    await client.query(SET_TENANT_SQL, [orgId]);
    // SET LOCAL lasts until the end of this transaction only.
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // If the connection dropped, ROLLBACK fails too; the first error is the useful one.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

// Where a company's data lives, read once per request while the tenant context
// is built (src/mcp-auth.ts). It always asks the SHARED database, because that is
// where the tenants table is authoritative, and it reads only the company's own
// row (row-level security applies here like anywhere else).
//
// A company with no row is on the shared tier. A dedicated company must name a
// binding this deployment really has; otherwise this throws and the request fails,
// because falling back to the shared tables would show the company an empty database.
export async function lookupTenant(orgId: string): Promise<{ tier: Tier; database: string }> {
  const row = await withClientAt(env.HYPERDRIVE.connectionString, (client) =>
    inTenantTransaction(client, orgId, {}, async (c) => {
      const { rows } = await c.query<{ tier: Tier; database_binding: string | null }>(
        "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
        [orgId],
      );
      return rows[0];
    }),
  );
  if (!row || row.tier === "shared") return { tier: "shared", database: SHARED_DATABASE };
  if (!row.database_binding || !isDedicatedBinding(row.database_binding)) {
    throw new Error("A dedicated company has no valid database setting in the tenants table.");
  }
  // Fail now, with a clear message, if this deployment lacks the binding.
  connectionStringFor(row.database_binding);
  return { tier: "dedicated", database: row.database_binding };
}

// Wraps a tool handler that reads from or writes to Neon. It does two things:
// 1. It reads the caller's company and user from the verified identity and
//    passes them in (and the ctx, for forTenant), so a tool never takes them
//    from its arguments.
// 2. It turns a database failure into a clear tool error. The model sees only
//    that the database failed. The log gets the kind of failure, never the rows
//    or the connection details (see log.ts).
export function withDatabaseErrors<Args, Ctx extends HasAuthInfo, Result>(
  action: string,
  handler: (args: Args, caller: Identity, ctx: Ctx) => Promise<Result>,
  advice = "Try again in a moment.",
) {
  return async (args: Args, ctx: Ctx): Promise<Result | ReturnType<typeof toolError>> => {
    const caller = getIdentity(ctx);
    try {
      return await handler(args, caller, ctx);
    } catch (error) {
      logFailure(`database: could not ${action}`, error);
      return toolError(`Could not ${action}: the sales database is temporarily unavailable. ${advice}`);
    }
  };
}
