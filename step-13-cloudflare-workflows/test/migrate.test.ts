import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checksum, migrate, parseMigration, type Migration } from "../scripts/migrate-lib.ts";
import { emptyDatabase } from "./db-helpers";

// The migration runner, against a real, empty Postgres database each time. A
// mock could not tell us whether the SQL, the transaction or the lock works.

const m = (version: number, name: string, sql: string): Migration => ({ version, name, sql });

async function tables(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
  );
  return rows.map((row) => row.table_name);
}

describe("migration runner", () => {
  let db: Awaited<ReturnType<typeof emptyDatabase>>;
  beforeEach(async () => {
    db = await emptyDatabase();
  });
  afterEach(() => db.close());

  it("applies files in number order and records each one", async () => {
    // Given out of order on purpose: the runner sorts by number.
    const report = await migrate(db.client, [
      m(2, "add_orders", "CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customers (id))"),
      m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)"),
    ]);

    expect(report.applied.map((x) => x.version)).toEqual([1, 2]);
    expect(await tables(db.client)).toEqual(["customers", "orders", "schema_migrations"]);

    const { rows } = await db.client.query("SELECT version, name FROM schema_migrations ORDER BY version");
    expect(rows).toEqual([
      { version: 1, name: "add_customers" },
      { version: 2, name: "add_orders" },
    ]);
  });

  it("does nothing the second time", async () => {
    const files = [m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)")];
    await migrate(db.client, files);
    const second = await migrate(db.client, files);

    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied).toBe(1);
  });

  it("applies only the new file when one is added", async () => {
    const first = m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)");
    await migrate(db.client, [first]);
    const report = await migrate(db.client, [first, m(2, "add_products", "CREATE TABLE products (id integer PRIMARY KEY)")]);

    expect(report.applied.map((x) => x.name)).toEqual(["add_products"]);
    expect(report.alreadyApplied).toBe(1);
  });

  it("refuses a file that was edited after it was applied, and applies nothing else", async () => {
    await migrate(db.client, [m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)")]);

    await expect(
      migrate(db.client, [
        m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY, email text)"),
        m(2, "add_products", "CREATE TABLE products (id integer PRIMARY KEY)"),
      ]),
    ).rejects.toThrow(/0001_add_customers\.sql was changed after it was applied/);

    // The new file was not applied, even though it was fine.
    expect(await tables(db.client)).toEqual(["customers", "schema_migrations"]);
  });

  it("refuses a new file numbered below one that is already applied", async () => {
    await migrate(db.client, [m(5, "five", "CREATE TABLE five (id integer)")]);

    await expect(
      migrate(db.client, [m(3, "three", "CREATE TABLE three (id integer)"), m(5, "five", "CREATE TABLE five (id integer)")]),
    ).rejects.toThrow(/0003_three\.sql is numbered lower/);
    expect(await tables(db.client)).toEqual(["five", "schema_migrations"]);
  });

  it("refuses two files with the same number", async () => {
    await expect(
      migrate(db.client, [m(1, "a", "SELECT 1"), m(1, "b", "SELECT 1")]),
    ).rejects.toThrow(/Two migration files are numbered 1/);
  });

  it("rolls a failing file back completely and keeps the files before it", async () => {
    await expect(
      migrate(db.client, [
        m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)"),
        // The first statement works and the second is wrong SQL: both must be undone.
        m(2, "broken", "CREATE TABLE half_done (id integer); INSERT INTO no_such_table VALUES (1);"),
        m(3, "never_reached", "CREATE TABLE never (id integer)"),
      ]),
    ).rejects.toThrow(/0002_broken\.sql failed and was rolled back: .*no_such_table/);

    expect(await tables(db.client)).toEqual(["customers", "schema_migrations"]);
    const { rows } = await db.client.query("SELECT version FROM schema_migrations");
    expect(rows).toEqual([{ version: 1 }]);

    // After the file is fixed, a re-run picks up where it stopped.
    const report = await migrate(db.client, [
      m(1, "add_customers", "CREATE TABLE customers (id integer PRIMARY KEY)"),
      m(2, "broken", "CREATE TABLE fixed (id integer)"),
    ]);
    expect(report.applied.map((x) => x.version)).toEqual([2]);
  });

  it("applies each file once when two runs start at the same time", async () => {
    // A file that is not safe to run twice: a second run would fail on the
    // duplicate key, or leave two rows.
    const files = [
      m(1, "log", "CREATE TABLE run_log (n integer PRIMARY KEY)"),
      m(2, "fill", "INSERT INTO run_log VALUES (1)"),
    ];
    // A second connection to the same database, because one client can't run two things at once.
    const other = new Client({ connectionString: db.url });
    other.on("error", () => undefined);
    await other.connect();
    try {
      const reports = await Promise.all([migrate(db.client, files), migrate(other, files)]);
      // Between them the files were applied exactly once.
      expect(reports.reduce((sum, r) => sum + r.applied.length, 0)).toBe(2);
      const { rows } = await db.client.query("SELECT count(*)::int AS n FROM run_log");
      expect(rows[0].n).toBe(1);
    } finally {
      await other.end();
    }
  });
});

describe("migration file names", () => {
  it("reads the number and the name", () => {
    expect(parseMigration("0003_normalize_orders.sql", "SELECT 1")).toEqual({
      version: 3,
      name: "normalize_orders",
      sql: "SELECT 1",
    });
  });

  it.each(["3_x.sql", "0003-x.sql", "0003_X.sql", "0003_x.txt", "notes.sql"])("rejects %s", (file) => {
    expect(() => parseMigration(file, "SELECT 1")).toThrow(/not a migration file name/);
  });

  it("gives the same checksum for the same text and a different one after any edit", () => {
    expect(checksum("SELECT 1")).toBe(checksum("SELECT 1"));
    expect(checksum("SELECT 1")).not.toBe(checksum("SELECT 1 "));
  });
});
