import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { migrate } from "../scripts/migrate-lib.ts";
import { CONNECTOR_ROLE } from "../scripts/role-checks.ts";
import { TEST_OWNER_ROLE } from "./test-roles";
import { readMigrations } from "../scripts/read-migrations.ts";

// Gives the test run a real Postgres that it owns, so a wrong SQL statement
// fails a test instead of passing against a mock.
//
// It runs once, in Node, before any test file:
//   1. starts a throwaway Postgres in Docker (or uses TEST_DATABASE_URL, for CI
//      with a Postgres service container),
//   2. applies the real db/migrations files to a template database with the
//      same runner `npm run db:migrate` uses,
//   3. tells the tests how to reach it. Each test file then clones the template
//      into a database of its own (test/use-test-database.ts).
// When the run ends the container is removed.
//
// It never touches Neon: any address that is not on this computer is refused.

declare module "vitest" {
  export interface ProvidedContext {
    // adminUrl: a login that can do anything, for setup and for breaking things on purpose.
    // connectorPassword: the password of stockroom_app, the role the Worker connects as.
    // ownerPassword: the password of stockroom_owner, a non-superuser that owns the tables and is
    // subject to forced row-level security (see test/test-roles.ts).
    testDatabase: { adminUrl: string; template: string; connectorPassword: string; ownerPassword: string };
  }
}

// Neon's Postgres major version is 18. The default is the image already on this
// computer; set TEST_POSTGRES_IMAGE=pgvector/pgvector:pg18 to match Neon exactly.
const IMAGE = process.env.TEST_POSTGRES_IMAGE ?? "pgvector/pgvector:pg16";
const TEMPLATE = "stockroom_template";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function assertLocal(url: URL): void {
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new Error(
      `Refusing to run tests against "${url.hostname}". Tests only use a Postgres on this computer, never Neon.`,
    );
  }
}

// Tests need a Postgres on this computer. Say so plainly when there is no way to get one.
function assertDockerWorks(): void {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 20_000 });
  } catch {
    throw new Error(
      [
        "The tests need a Postgres on this computer, and Docker is not available to start one.",
        "Either install and start Docker, then run npm test again,",
        "or point TEST_DATABASE_URL at a Postgres you run yourself, for example:",
        "  TEST_DATABASE_URL=postgres://postgres:password@localhost:5432/postgres npm test",
        "Use an admin login on a local Postgres: the run creates and drops its own databases there.",
        "Never use your Neon dev or step-14 branch: the tests are not meant to run on Neon.",
      ].join("\n"),
    );
  }
}

async function waitUntilReady(adminUrl: string): Promise<void> {
  // The Postgres image starts, restarts once after setting itself up, then listens
  // for good, so try for a while.
  for (let attempt = 0; attempt < 60; attempt++) {
    const client = new pg.Client({ connectionString: adminUrl });
    client.on("error", () => undefined);
    try {
      await client.connect();
      await client.query("SELECT 1");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  throw new Error("The test Postgres did not become ready in 30 seconds.");
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let adminUrl = process.env.TEST_DATABASE_URL;
  let container: string | undefined;
  // Migration 0007 creates the connector role with no password, as it does on Neon.
  // The test run sets one, as `npm run db:connector` does there.
  const connectorPassword = randomBytes(16).toString("hex");
  const ownerPassword = randomBytes(16).toString("hex");

  if (adminUrl) {
    assertLocal(new URL(adminUrl));
  } else {
    assertDockerWorks();
    const password = randomBytes(12).toString("hex");
    // -p 127.0.0.1::5432 publishes the port on this computer only, on a free port Docker picks.
    container = execFileSync(
      "docker",
      ["run", "-d", "--rm", "-e", `POSTGRES_PASSWORD=${password}`, "-p", "127.0.0.1::5432", IMAGE],
      { encoding: "utf8" },
    ).trim();
    const mapped = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" });
    const port = /:(\d+)\s*$/m.exec(mapped)?.[1];
    if (!port) throw new Error(`Could not find the port of test container ${container}.`);
    adminUrl = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
  }

  try {
    await waitUntilReady(adminUrl);

    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      // The owner of the tables: a login that can create roles and objects (as the
      // real owner can) but is no superuser and has no BYPASSRLS, so forced
      // row-level security applies to it. Made again with a fresh password each run.
      await admin.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${TEST_OWNER_ROLE}') THEN
            CREATE ROLE ${TEST_OWNER_ROLE} LOGIN;
          END IF;
        END $$`);
      await admin.query(`ALTER ROLE ${TEST_OWNER_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE PASSWORD '${ownerPassword}'`);
      await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
      await admin.query(`CREATE DATABASE ${TEMPLATE} OWNER ${TEST_OWNER_ROLE}`);
    } finally {
      await admin.end();
    }

    // pgvector is not a "trusted" extension, so only a superuser may create it here. On Neon
    // the project owner may (the console enables it for you), so migration 0011's
    // CREATE EXTENSION IF NOT EXISTS does the work there. Here the admin does it first and
    // the migration finds it already installed.
    const withVector = new URL(adminUrl);
    withVector.pathname = `/${TEMPLATE}`;
    const vectorAdmin = new pg.Client({ connectionString: withVector.toString() });
    await vectorAdmin.connect();
    try {
      await vectorAdmin.query("CREATE EXTENSION IF NOT EXISTS vector");
    } finally {
      await vectorAdmin.end();
    }

    // The real migrations, in the template, run AS THE OWNER with the same runner
    // `npm run db:migrate` uses. A template must have no open connections when it
    // is cloned, so this client closes first.
    const templateUrl = new URL(adminUrl);
    templateUrl.pathname = `/${TEMPLATE}`;
    templateUrl.username = TEST_OWNER_ROLE;
    templateUrl.password = ownerPassword;
    const client = new pg.Client({ connectionString: templateUrl.toString() });
    await client.connect();
    try {
      await migrate(client, readMigrations());
    } finally {
      await client.end();
    }
    // Migration 0007 creates the connector with no password, as it does on Neon.
    // The test run sets one, as `npm run db:connector` does there. A role is shared by
    // every database in the server, so this once is enough.
    const setPasswords = new pg.Client({ connectionString: adminUrl });
    await setPasswords.connect();
    try {
      await setPasswords.query(`ALTER ROLE ${CONNECTOR_ROLE} PASSWORD '${connectorPassword}'`);
    } finally {
      await setPasswords.end();
    }
  } catch (error) {
    if (container) execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    throw error;
  }

  project.provide("testDatabase", { adminUrl, template: TEMPLATE, connectorPassword, ownerPassword });

  return async () => {
    if (container) {
      execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    } else {
      // A Postgres we did not start: remove only the template this run made.
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${TEMPLATE} WITH (FORCE)`);
      await admin.end();
    }
  };
}
