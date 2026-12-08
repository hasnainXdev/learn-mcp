import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using the same wrangler.jsonc as
// `npm run dev`, so the Worker under test is the real one.
export default defineConfig(async () => {
  // The sign-in tables come from the same migration files that are applied to
  // the real database. test/apply-migrations.ts runs them before each test file.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      }),
    ],
    // The first request in a file loads the whole Worker, Better Auth included,
    // which can take longer than the 5 second default.
    test: {
      // Starts a Postgres for the run (Docker) and migrates a template database.
      globalSetup: ["./test/global-setup.ts"],
      // The first file applies the D1 sign-in tables; the second gives each test
      // file its own copy of the Postgres template.
      setupFiles: ["./test/apply-migrations.ts", "./test/use-test-database.ts"],
      testTimeout: 30_000,
    },
  };
});
