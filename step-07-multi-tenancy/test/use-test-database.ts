import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, inject } from "vitest";
import { CONNECTOR_ROLE } from "../scripts/role-checks";
import { TEST_OWNER_ROLE } from "./test-roles";

// Runs before every test file, inside the Workers runtime. It clones the
// migrated template (see global-setup.ts) into a database that only this file
// uses, and points the Worker's HYPERDRIVE binding at it, logged in as the
// connector role (stockroom_app), exactly the login the real Worker has. A test
// that passes therefore passes with the connector's limited rights, not with an
// admin's. Files can't affect each other, and nothing here ever touches Neon.
const { adminUrl, template, connectorPassword } = inject("testDatabase");
const name = `t_${crypto.randomUUID().replaceAll("-", "")}`;

async function admin<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

// OWNER keeps the clone's tables owned by the non-superuser owner, not the admin.
await admin((client) => client.query(`CREATE DATABASE ${name} TEMPLATE ${template} OWNER ${TEST_OWNER_ROLE}`));

const url = new URL(adminUrl);
url.pathname = `/${name}`;
url.username = CONNECTOR_ROLE;
url.password = connectorPassword;
// In production, Hyperdrive supplies this binding. Here a small stand-in with the
// one property the code reads, pointing straight at this file's database.
// (Hyperdrive's own pooling and caching are not part of what these tests check.)
Object.defineProperty(env, "HYPERDRIVE", { value: { connectionString: url.toString() }, configurable: true, writable: true });

// Only the database this file created is dropped.
afterAll(() => admin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)));
