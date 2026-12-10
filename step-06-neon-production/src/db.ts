import { env } from "cloudflare:workers";
import { Client } from "pg";
import { getIdentity, type HasAuthInfo, type Identity } from "./identity";
import { describeDatabaseError, logFailure } from "./log";
import { SET_TENANT_SQL } from "./tenant";
import { toolError } from "./tool-errors";

// The only file that imports "pg". Business data lives in Neon Postgres; the
// sign-in data stays in D1 (see auth.ts and members.ts).
//
// The Worker reaches Neon through Hyperdrive (the HYPERDRIVE binding), logged in
// as the connector role stockroom_app, which cannot change the schema (see
// db/migrations/0007_connector_role.sql).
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

export async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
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
  return withClient(async (client) => {
    await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    try {
      await client.query(SET_TENANT_SQL, [caller.orgId]);
      // SET LOCAL lasts until the end of this transaction only.
      await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
      const result = await run(client, caller);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // If the connection dropped, ROLLBACK fails too; the first error is the useful one.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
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
