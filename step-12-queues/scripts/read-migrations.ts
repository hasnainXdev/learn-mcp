import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseMigration, type Migration } from "./migrate-lib.ts";

// Reads db/migrations/*.sql. Kept apart from migrate-lib.ts because it needs
// the file system: the command and the test setup use it, the Worker never does.
export const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

export function readMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => parseMigration(file, readFileSync(path.join(dir, file), "utf8")));
}
