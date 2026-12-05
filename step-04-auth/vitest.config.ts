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
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 30_000 },
  };
});
