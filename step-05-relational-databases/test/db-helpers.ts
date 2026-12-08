import { Client } from "pg";
import { afterAll, inject } from "vitest";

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
