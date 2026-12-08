import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, inject } from "vitest";

// Runs before every test file, inside the Workers runtime. It clones the
// migrated template (see global-setup.ts) into a database that only this file
// uses, and points the Worker's DATABASE_URL at it. Files can't affect each
// other, and nothing here ever touches Neon.
const { adminUrl, template } = inject("testDatabase");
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

await admin((client) => client.query(`CREATE DATABASE ${name} TEMPLATE ${template}`));

const url = new URL(adminUrl);
url.pathname = `/${name}`;
env.DATABASE_URL = url.toString();

// Only the database this file created is dropped.
afterAll(() => admin((client) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)));
