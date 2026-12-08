// The Neon address the command-line scripts (migrate, seed) connect to.
//
// The Worker uses Neon's pooled address ("-pooler" in the host name). The scripts
// need a session of their own (a lock, DDL, one transaction after another), so
// they use the direct address: MIGRATE_DATABASE_URL if you set it, else
// DATABASE_URL without "-pooler".
export function directConnectionUrl(): URL {
  const raw = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!raw) {
    throw new Error("No DATABASE_URL. Put your Neon connection string in .dev.vars (see .dev.vars.example).");
  }
  const url = new URL(raw);
  if (!process.env.MIGRATE_DATABASE_URL) url.hostname = url.hostname.replace("-pooler", "");
  // channel_binding is a pooler/Neon extra the scripts do not need, and it can
  // fail against the direct address from some networks.
  url.searchParams.delete("channel_binding");
  return url;
}
