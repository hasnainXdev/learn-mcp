import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import pg from "pg";
import { directConnectionUrl } from "./connection.ts";
import { CONNECTOR_ROLE, readRoleFacts, roleProblems } from "./role-checks.ts";

// Gives the connector role (stockroom_app) a random password and saves its
// connection string in a git-ignored file, so the secret never appears on screen,
// in a migration or in chat.
//
//   npm run db:connector        the dev branch   (owner string in .env.dev)
//   npm run db:connector:step   the step-06 branch (owner string in .env.step-06)
//
// Each command writes one file:
//   .env.connector-dev     CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=...
//                          read by `npm run dev`, so the local Worker connects as the connector
//   .env.connector-step-06 CONNECTOR_URL=...
//                          the string you give to `wrangler hyperdrive create`
//
// It refuses to overwrite an existing file, because a new password would lock out
// anything (a Hyperdrive config) still using the old one. Delete the file yourself
// to rotate on purpose, then update Hyperdrive with the new string.

const [outFile, variable] = process.argv.slice(2);
const ALLOWED_VARIABLES = ["CONNECTOR_URL", "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"];
// ".env.*" is in .gitignore, so these files can never be committed by accident.
if (!outFile || !/^\.env\.connector-[a-z0-9-]+$/.test(outFile) || !variable || !ALLOWED_VARIABLES.includes(variable)) {
  console.error("Use the npm scripts: npm run db:connector or npm run db:connector:step.");
  process.exit(1);
}
if (existsSync(outFile)) {
  console.error(
    `${outFile} already exists, so the password is already set and in use. ` +
      `A new password would lock out whatever still uses the old one. ` +
      `To rotate it on purpose, delete ${outFile}, run this again, then update Hyperdrive.`,
  );
  process.exit(1);
}

let owner: URL;
try {
  owner = directConnectionUrl();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
console.log(`Target: ${owner.hostname}${owner.pathname}`);

const client = new pg.Client({ connectionString: owner.toString(), connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error("connection error:", error.message));

try {
  await client.connect();

  // Refuse before changing anything if the role is missing or unsafe.
  const before = roleProblems(await readRoleFacts(client));
  if (before.length > 0) throw new Error(`Cannot use ${CONNECTOR_ROLE}: ${before.join("; ")}.`);

  // base64url is only letters, digits, "-" and "_", so it is safe inside a SQL
  // string and inside a URL. (ALTER ROLE cannot take a bound parameter.)
  const password = randomBytes(32).toString("base64url");
  await client.query(`ALTER ROLE ${CONNECTOR_ROLE} PASSWORD '${password}'`);

  const connector = new URL(owner.toString());
  connector.username = CONNECTOR_ROLE;
  connector.password = password;
  writeFileSync(outFile, `${variable}=${connector.toString()}\n`, { mode: 0o600 });

  // Prove the new login works and is the safe role, from a second connection.
  const check = new pg.Client({ connectionString: connector.toString(), connectionTimeoutMillis: 15_000 });
  check.on("error", () => undefined);
  await check.connect();
  try {
    const who = (await check.query("SELECT current_user AS u")).rows[0].u;
    console.log(`Logged in as ${who}. Password set.`);
  } finally {
    await check.end().catch(() => undefined);
  }
  console.log(`Saved the connection string in ${outFile} (git-ignored, mode 600). It was not printed.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
