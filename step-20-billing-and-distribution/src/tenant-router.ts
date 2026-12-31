import { env } from "cloudflare:workers";
import { UNRESOLVED_DATABASE } from "./identity";

// The tenant router: turns "which database is this company in" into the address
// of that database. It is the ONLY place that picks a Hyperdrive binding, and
// src/db.ts is the only caller. Tools never see it: they ask forTenant for a
// transaction and get one in the right database, whichever tier the company is on.
//
// It has no database driver in it, only the choice of binding, so it is easy to
// read and to test.

// The shared database: every company starts here.
export const SHARED_DATABASE = "HYPERDRIVE";

// A dedicated company's binding names follow this pattern (the same pattern the
// tenants table enforces). Anything else is refused, so a bad row in the table
// can never make the Worker read an arbitrary binding such as a secret.
const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]{1,40}$/;

export function isDedicatedBinding(name: string): boolean {
  return DEDICATED_BINDING.test(name);
}

// Every database this deployment has, shared first. Only the Stripe webhook lookup
// needs it: it does not yet know which company (so which database) an event is for.
export function databaseBindings(): string[] {
  return [SHARED_DATABASE, ...Object.keys(env).filter(isDedicatedBinding)];
}

// What a Hyperdrive binding looks like to the code: one property, the address.
function connectionStringOf(binding: unknown): string | undefined {
  const value = (binding as { connectionString?: unknown } | undefined)?.connectionString;
  return typeof value === "string" && value !== "" ? value : undefined;
}

// The address for a company's database. `database` is the binding name, taken
// from the verified tenant context (never from input).
//
// It FAILS CLOSED. A dedicated company whose binding is missing from this
// deployment gets an error, never the shared database: sending it to the shared
// tables would show it an empty company and would hide a deployment mistake.
export function connectionStringFor(database: string): string {
  const bindings = env as unknown as Record<string, unknown>;
  if (database === UNRESOLVED_DATABASE) {
    throw new Error("This company's database could not be looked up for this request.");
  }
  if (database !== SHARED_DATABASE && !isDedicatedBinding(database)) {
    throw new Error("This company's database setting is not valid.");
  }
  const connectionString = connectionStringOf(bindings[database]);
  if (!connectionString) {
    throw new Error(
      database === SHARED_DATABASE
        ? "The shared database is not configured for this deployment."
        : `This company's dedicated database (${database}) is not configured for this deployment.`,
    );
  }
  return connectionString;
}
