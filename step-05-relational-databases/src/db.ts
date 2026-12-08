import { env } from "cloudflare:workers";
import { Client } from "pg";
import { getIdentity, type HasAuthInfo, type Identity } from "./identity";
import { toolError } from "./tool-errors";

// The only file that imports "pg". Business data lives in Neon Postgres; the
// sign-in data stays in D1 (see auth.ts and members.ts).
//
// A Worker cannot keep an open connection between requests, so there is no
// shared Pool: every call opens a Client, uses it and closes it. Step 6 puts
// Hyperdrive in front of Neon, and Hyperdrive does the pooling.

// Fail fast instead of leaving the model waiting on a database that is asleep.
const CONNECT_TIMEOUT_MS = 10_000;
// A tool that runs longer than this is almost certainly a wrong query.
const STATEMENT_TIMEOUT_MS = 5_000;

export async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // Without this listener a dropped connection is an unhandled "error" event
  // and takes the whole request down. With it, the failure is logged here and
  // the query that was waiting rejects, which the caller turns into a tool error.
  // Only the message is logged: nothing from the connection string.
  client.on("error", (error) => {
    console.error("postgres: connection error:", error.message);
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

// Runs `run` in a read-only transaction with a time limit. The database itself
// refuses any INSERT, UPDATE, DELETE or DDL inside it, so a read-only tool
// cannot change data even if its SQL is wrong. REPEATABLE READ means every query
// in `run` sees the same snapshot, so a tool that asks two questions (compare_designs)
// never compares data from two different moments.
export function readOnly<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query("BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ");
    try {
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
  });
}

// Wraps a tool handler that reads from Neon. It does two things:
// 1. It reads the caller's company and user from the verified identity and
//    passes them in, so a tool never takes them from its arguments.
// 2. It turns a database failure into a clear tool error. The real error goes
//    to the Worker's logs, not to the model, because it can contain internal details.
export function withDatabaseErrors<Args, Ctx extends HasAuthInfo, Result>(
  action: string,
  handler: (args: Args, caller: Identity) => Promise<Result>,
  advice = "Try again in a moment.",
) {
  return async (args: Args, ctx: Ctx): Promise<Result | ReturnType<typeof toolError>> => {
    const caller = getIdentity(ctx);
    try {
      return await handler(args, caller);
    } catch (error) {
      console.error(`database: could not ${action}`, error);
      return toolError(`Could not ${action}: the sales database is temporarily unavailable. ${advice}`);
    }
  };
}
