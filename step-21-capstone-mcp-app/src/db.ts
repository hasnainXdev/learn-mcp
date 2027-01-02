import { env } from "cloudflare:workers";
import { Client } from "pg";
import { getIdentity, type HasAuthInfo, type Identity } from "./identity";
import { describeDatabaseError, logFailure } from "./log";
import { SET_TENANT_SQL } from "./tenant";
import { toolError } from "./tool-errors";
import { inSpan } from "./observability";

// The only file that imports "pg". Business data lives in Neon Postgres,
// reached through the HYPERDRIVE binding; sign-in data stays in D1 (auth.ts,
// members.ts). The Worker logs in as the least-privilege connector role
// stockroom_app (db/migrations/0001_connector_role.sql).
//
// A Worker cannot keep an open connection between requests, so every call opens
// a Client, uses it inside ONE transaction and closes it. Hyperdrive holds the
// real pooled connections to Neon and lends one for the transaction.
//
// THE RULE: business data is reached only through forTenant() below. It is the
// one place that opens a transaction and sets the company as a transaction-local
// bound parameter, so row-level security always knows whose rows a query may see.
// withClient is exported only for tests and error-path checks; no tool uses it.

const CONNECT_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 5_000;

export { describeDatabaseError };

export function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return withClientAt(env.HYPERDRIVE.connectionString, run);
}

async function withClientAt<T>(connectionString: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  client.on("error", (error) => {
    logFailure("postgres: connection error", error);
  });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// Runs `run` for one company, in one transaction, and nothing else may touch
// business data:
//   1. reads the company from the VERIFIED identity, never from an argument,
//   2. opens a transaction (read-only unless { write: true }),
//   3. sets the company for that transaction with set_config(..., $1, true), so
//      row-level security shows `run` only that company's rows,
//   4. commits, or rolls everything back on error.
//
// Read-only transactions use REPEATABLE READ, so every query in `run` sees the
// same snapshot. SET LOCAL (is_local=true) means the company is forgotten when
// the connection goes back to Hyperdrive's pool (book lesson 19.9).
export async function forTenant<T>(
  ctx: HasAuthInfo,
  run: (client: Client, caller: Identity) => Promise<T>,
  options: { write?: boolean } = {},
): Promise<T> {
  const caller = getIdentity(ctx);
  return inSpan("neon.transaction", { "db.write": options.write === true }, () =>
    withClientAt(env.HYPERDRIVE.connectionString, (client) =>
      inTenantTransaction(client, caller.orgId, options, (c) => run(c, caller)),
    ),
  );
}

async function inTenantTransaction<T>(
  client: Client,
  orgId: string,
  options: { write?: boolean },
  run: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
  try {
    await client.query(SET_TENANT_SQL, [orgId]);
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

// Wraps a tool handler that reads or writes Neon. It passes the caller's
// verified identity (never from tool args) and turns a database failure into a
// clear, recoverable tool error. The log gets the kind of failure, never rows or
// connection details.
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
      return toolError(`Could not ${action}: the inventory database is temporarily unavailable. ${advice}`);
    }
  };
}
