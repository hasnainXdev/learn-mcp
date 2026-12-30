// Which databases hold company data, read from wrangler.jsonc, so there is one
// list and it cannot drift from what the Worker is really bound to.
//
// The shared database is the Hyperdrive binding HYPERDRIVE. Every other Hyperdrive
// binding named HYPERDRIVE_<NAME> is a dedicated tenant database (TENANCY.md).
// By convention, the owner connection string of HYPERDRIVE_ENTERPRISE is in
// .env.enterprise (DATABASE_URL=...) and its connector string in
// .env.connector-enterprise, written by `npm run db:connector:enterprise`.
// A name, never a secret, is what wrangler.jsonc and the tenants table hold.

export const SHARED_BINDING = "HYPERDRIVE";

export interface TenantDatabase {
  // The Hyperdrive binding name.
  binding: string;
  // The git-ignored file holding this database's OWNER connection string.
  envFile: string;
}

// wrangler.jsonc is JSON with comments on lines of their own. (A "//" inside a
// string, such as an https address, is left alone: only whole-line comments go.)
export function parseJsonc(text: string): unknown {
  const withoutComments = text.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const withoutTrailingCommas = withoutComments.replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

export function hyperdriveBindings(wranglerText: string): string[] {
  const config = parseJsonc(wranglerText) as { hyperdrive?: { binding?: unknown }[] };
  return (config.hyperdrive ?? []).flatMap((entry) => (typeof entry.binding === "string" ? [entry.binding] : []));
}

// HYPERDRIVE_ENTERPRISE -> "enterprise"; HYPERDRIVE_ACME_RETAIL -> "acme-retail".
export function nameOf(binding: string): string {
  return binding.replace(/^HYPERDRIVE_/, "").toLowerCase().replaceAll("_", "-");
}

// The dedicated databases of this deployment, in a stable order.
export function dedicatedDatabases(wranglerText: string): TenantDatabase[] {
  return hyperdriveBindings(wranglerText)
    .filter((binding) => /^HYPERDRIVE_[A-Z0-9_]{1,40}$/.test(binding))
    .sort()
    .map((binding) => ({ binding, envFile: `.env.${nameOf(binding)}` }));
}
