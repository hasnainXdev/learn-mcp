import { describe, expect, it } from "vitest";
import { migrateAll } from "../scripts/migrate-all-lib.ts";
import { parseMigration } from "../scripts/migrate-lib.ts";
import { dedicatedDatabases, hyperdriveBindings, nameOf, parseJsonc } from "../scripts/tenant-databases.ts";
import wranglerText from "../wrangler.jsonc?raw";
import { asAdmin, emptyDatabase } from "./db-helpers";

// `npm run db:migrate:all`: the same numbered migrations on every tenant database.

const migrations = [
  parseMigration("0001_things.sql", "CREATE TABLE things (id integer PRIMARY KEY);"),
  parseMigration("0002_more.sql", "CREATE TABLE more_things (id integer PRIMARY KEY);"),
];

const tablesOf = async (url: string) => {
  const name = new URL(url).pathname.slice(1);
  return asAdmin(async (c) => (await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1")).rows.map((r) => r.table_name as string), name);
};

describe("migrateAll", () => {
  it("applies every migration to every database and reports each one", async () => {
    const [shared, dedicated] = [await emptyDatabase(), await emptyDatabase()];
    await shared.close();
    await dedicated.close();
    const results = await migrateAll(
      [
        { name: "shared", url: shared.url },
        { name: "HYPERDRIVE_ENTERPRISE", url: dedicated.url },
      ],
      migrations,
    );
    expect(results).toEqual([
      { name: "shared", ok: true, applied: 2, alreadyApplied: 0 },
      { name: "HYPERDRIVE_ENTERPRISE", ok: true, applied: 2, alreadyApplied: 0 },
    ]);
    const expected = ["more_things", "schema_migrations", "things"];
    expect(await tablesOf(shared.url)).toEqual(expected);
    expect(await tablesOf(dedicated.url)).toEqual(expected);
  });

  it("skips what a database already has, so a second run changes nothing", async () => {
    const db = await emptyDatabase();
    await db.close();
    await migrateAll([{ name: "a", url: db.url }], migrations);
    const again = await migrateAll([{ name: "a", url: db.url }], migrations);
    expect(again).toEqual([{ name: "a", ok: true, applied: 0, alreadyApplied: 2 }]);
  });

  it("brings a database that is behind up to date, and leaves one that is current alone", async () => {
    const [behind, current] = [await emptyDatabase(), await emptyDatabase()];
    await Promise.all([behind.close(), current.close()]);
    await migrateAll([{ name: "behind", url: behind.url }], migrations.slice(0, 1));
    await migrateAll([{ name: "current", url: current.url }], migrations);
    const results = await migrateAll([{ name: "behind", url: behind.url }, { name: "current", url: current.url }], migrations);
    expect(results.map((r) => [r.name, r.applied, r.alreadyApplied])).toEqual([["behind", 1, 1], ["current", 0, 2]]);
  });

  it("keeps going when one database fails, and says which one and why", async () => {
    const good = await emptyDatabase();
    await good.close();
    const results = await migrateAll(
      [
        { name: "unreachable", url: "postgres://nobody:nothing@127.0.0.1:1/none" },
        { name: "missing", url: undefined },
        { name: "good", url: good.url },
      ],
      migrations,
    );
    expect(results.map((r) => [r.name, r.ok])).toEqual([["unreachable", false], ["missing", false], ["good", true]]);
    expect(results[1].error).toMatch(/no owner connection string/);
    // A failure never carries the connection string or its password.
    expect(JSON.stringify(results[0])).not.toContain("nothing");
    expect(await tablesOf(good.url)).toContain("more_things");
  });

  it("rolls back a migration that fails, and leaves the other databases migrated", async () => {
    const [broken, fine] = [await emptyDatabase(), await emptyDatabase()];
    await Promise.all([broken.close(), fine.close()]);
    // The broken database already has a table the second migration also wants to create.
    await asAdmin((c) => c.query("CREATE TABLE more_things (id integer)"), broken.name);
    const results = await migrateAll([{ name: "broken", url: broken.url }, { name: "fine", url: fine.url }], migrations);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/0002_more\.sql failed and was rolled back/);
    expect(results[1].ok).toBe(true);
  });
});

describe("which databases the command migrates", () => {
  it("reads them from the Hyperdrive bindings in wrangler.jsonc", () => {
    expect(hyperdriveBindings(wranglerText)).toContain("HYPERDRIVE");
    // Until a dedicated database is bound there is only the shared one to migrate.
    for (const database of dedicatedDatabases(wranglerText)) expect(database.binding).toMatch(/^HYPERDRIVE_[A-Z0-9_]+$/);
  });

  it("treats every binding other than HYPERDRIVE as a dedicated database, with its own env file", () => {
    const config = `{
      // comments on their own lines are fine
      "name": "x", "vars": { "URL": "https://example.com/mcp" },
      "hyperdrive": [
        { "binding": "HYPERDRIVE", "id": "1" },
        { "binding": "HYPERDRIVE_ZETA_CO", "id": "2" },
        { "binding": "HYPERDRIVE_ENTERPRISE", "id": "3" },
      ],
    }`;
    expect(dedicatedDatabases(config)).toEqual([
      { binding: "HYPERDRIVE_ENTERPRISE", envFile: ".env.enterprise" },
      { binding: "HYPERDRIVE_ZETA_CO", envFile: ".env.zeta-co" },
    ]);
    expect(nameOf("HYPERDRIVE_ENTERPRISE")).toBe("enterprise");
    expect(parseJsonc(config)).toHaveProperty("vars.URL", "https://example.com/mcp");
  });
});
