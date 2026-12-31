import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth";

// Only for Better Auth's CLI (`npm run auth:generate`). The CLI runs in Node,
// where there is no D1 binding, so it gets a throwaway in-memory SQLite database.
// The schema it writes depends on the plugins and options in src/auth.ts, not on
// this database. Nothing here is bundled into the Worker.
//
// The script writes the full schema to scripts/schema.generated.sql. It is a
// reference to compare against, not a migration: when a plugin or option adds a
// table, copy only the new statements into a NEW numbered file in migrations/
// (as 0002_rate_limit.sql did) and never edit one that has already been applied.
export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  secret: "cli-only-secret-that-is-never-used-at-runtime",
  baseURL: "http://localhost:8787",
});
