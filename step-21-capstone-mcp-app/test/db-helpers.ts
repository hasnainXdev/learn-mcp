import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, inject } from "vitest";
import type { Identity } from "../src/identity";
import { TEST_OWNER_ROLE } from "./test-roles";

// Helpers for tests that talk to the test Postgres directly.

// A connection as the test Postgres's admin, for setup, checks and breaking things on purpose.
export async function asAdmin<T>(run: (client: Client) => Promise<T>, database?: string): Promise<T> {
  const url = new URL(inject("testDatabase").adminUrl);
  if (database) url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.toString() });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// A new, empty database (no tables at all), dropped when the file's tests end.
// Returns a connected client for it; the caller closes it with `close()`.
export async function emptyDatabase(): Promise<{ client: Client; name: string; url: string; close: () => Promise<void> }> {
  const name = `e_${crypto.randomUUID().replaceAll("-", "")}`;
  await asAdmin((admin) => admin.query(`CREATE DATABASE ${name}`));
  afterAll(() => asAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)));

  const url = new URL(inject("testDatabase").adminUrl);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.toString() });
  client.on("error", () => undefined);
  await client.connect();
  return { client, name, url: url.toString(), close: () => client.end().catch(() => undefined) };
}

// A connection as the OWNER of the tables, to this test file's own copy of the
// database (on Neon the owner is neondb_owner; here the test Postgres's admin).
// For work only the owner may do: seeding data, building tables for a test and
// checking what the migrations built. Code under test (the Worker's tools and
// src/db.ts) uses the connector instead, so it is tested with the rights it has.
export function asOwner<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const database = new URL(env.HYPERDRIVE.connectionString).pathname.slice(1);
  return asAdmin(run, database);
}

// A connection as the table owner (stockroom_owner), to this test file's database.
// Unlike asOwner (the test Postgres's superuser) it is NOT exempt from row-level
// security: forced policies apply to it, so it sees nothing until it sets a company,
// just like any owner role that does not bypass them. Use it to test code that runs
// as the owner, such as the seed script.
export function asTableOwner<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(env.HYPERDRIVE.connectionString);
  url.username = TEST_OWNER_ROLE;
  url.password = inject("testDatabase").ownerPassword;
  return connectTo(url.toString(), run);
}

// A connection as any role, for tests that need a login the other helpers do not make.
export async function connectTo<T>(connectionString: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// What a tool handler's second argument looks like for a verified caller, so tests
// can call forTenant directly. In production this comes from the verified token.
export function callerFor(orgId: string, userId = "test-user", role: Identity["role"] = "staff", database = "HYPERDRIVE") {
  return { http: { authInfo: { token: "test", clientId: "test", scopes: [], extra: { userId, orgId, role, tier: "shared", database, requestId: "test-request" } } } };
}

// A connection as the connector, the login the Worker has, to this file's database.
export function asConnector<T>(run: (client: Client) => Promise<T>): Promise<T> {
  return connectTo(env.HYPERDRIVE.connectionString, run);
}

export async function inTenant<T>(orgId: string, run: (client: Client) => Promise<T>): Promise<T> {
  return asOwner(async (client) => {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [orgId]);
    try {
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  });
}

export async function seedOrg(role: "staff" | "manager" = "staff"): Promise<string> {
  // D1 membership is created by auth helpers; for DB-only tests we just return an org id.
  return `org_test_${crypto.randomUUID().slice(0, 8)}`;
}


// A second copy of the migrated database, for a test that breaks something on purpose
// (plants a bug) without touching the database the other tests in the file use.
// Dropped when the file's tests end.
export async function scratchCopy() {
  const { adminUrl, template, connectorPassword } = inject("testDatabase");
  const name = `s_${crypto.randomUUID().replaceAll("-", "")}`;
  await asAdmin((admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${template} OWNER ${TEST_OWNER_ROLE}`));
  afterAll(() => asAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)));

  const connector = new URL(adminUrl);
  connector.pathname = `/${name}`;
  connector.username = "stockroom_app";
  connector.password = connectorPassword;

  return {
    name,
    // As the test Postgres's superuser, to plant the bug.
    admin: <T>(run: (client: Client) => Promise<T>) => asAdmin(run, name),
    // Runs `work` with the Worker's HYPERDRIVE binding pointing at this copy.
    async using<T>(work: () => Promise<T>): Promise<T> {
      const saved = env.HYPERDRIVE;
      Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: connector.toString() }, configurable: true, writable: true });
      try {
        return await work();
      } finally {
        Object.defineProperty(env, "HYPERDRIVE", { value: saved, configurable: true, writable: true });
      }
    },
  };
}

// A second, dedicated tenant database: a copy of the migrated template, bound under
// `binding` (for example HYPERDRIVE_ENTERPRISE) the way a Hyperdrive config is bound
// in wrangler.jsonc, logged in as the connector. Dropped when the file's tests end.
// Call it at the top of a test file, like scratchCopy.
export async function dedicatedDatabase(binding: string) {
  const { adminUrl, template, connectorPassword } = inject("testDatabase");
  const name = `d_${crypto.randomUUID().replaceAll("-", "")}`;
  await asAdmin((admin) => admin.query(`CREATE DATABASE ${name} TEMPLATE ${template} OWNER ${TEST_OWNER_ROLE}`));

  const connector = new URL(adminUrl);
  connector.pathname = `/${name}`;
  connector.username = "stockroom_app";
  connector.password = connectorPassword;
  Object.defineProperty(env, binding, { value: { connectionString: connector.toString() }, configurable: true, writable: true });

  afterAll(async () => {
    Reflect.deleteProperty(env, binding);
    await asAdmin((admin) => admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  });

  return {
    name,
    binding,
    // As the test Postgres's superuser, to seed or inspect this database.
    admin: <T>(run: (client: Client) => Promise<T>) => asAdmin(run, name),
    // As the connector, the login the Worker has.
    connector: <T>(run: (client: Client) => Promise<T>) => connectTo(connector.toString(), run),
  };
}
