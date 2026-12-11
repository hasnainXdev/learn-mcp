// The Neon address the command-line scripts (migrate, seed) connect to.
//
// The Worker reaches Neon through Hyperdrive, which wants the direct address too
// (it is the pooler, so Neon's own pooler would be a second one on top).
// The scripts need a session of their own (a lock, DDL, one transaction after
// another), so they use the direct address as well: MIGRATE_DATABASE_URL if you
// set it, else DATABASE_URL without "-pooler". DATABASE_URL here is the OWNER's
// string, read from .env.dev or .env.step-07 (see .dev.vars.example); for a
// dedicated tenant database it is that database's owner string, in its own
// .env.<name> file (for example .env.enterprise).
export function directConnectionUrl(): URL {
  const raw = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!raw) {
    throw new Error("No DATABASE_URL. Put the owner connection string of the branch in .env.dev or .env.step-07 (see .dev.vars.example).");
  }
  return directUrlFrom(raw, process.env.MIGRATE_DATABASE_URL !== undefined);
}

// The direct address for an owner string. `asGiven` keeps the host as it is (a
// MIGRATE_DATABASE_URL is already the address the person meant).
export function directUrlFrom(raw: string, asGiven = false): URL {
  const url = new URL(raw);
  if (!asGiven) url.hostname = url.hostname.replace("-pooler", "");
  // channel_binding is a pooler/Neon extra the scripts do not need, and it can
  // fail against the direct address from some networks.
  url.searchParams.delete("channel_binding");
  return url;
}
