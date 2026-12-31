import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using the same wrangler.jsonc as
// `npm run dev`, so the Worker under test is the real one.
// The Worker declares a Hyperdrive binding, and Miniflare needs a local database
// address for it to start. Each test file replaces the binding with its own
// database (test/use-test-database.ts), so this one is never connected to.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgres://nobody:nobody@127.0.0.1:1/unused";
// The same for the dedicated tenant database's binding (test files that use it
// replace it with a real database, see dedicatedDatabase in test/db-helpers.ts).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgres://nobody:nobody@127.0.0.1:1/unused";

export default defineConfig(async () => {
  // The sign-in tables come from the same migration files that are applied to
  // the real database. test/apply-migrations.ts runs them before each test file.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // The AI binding only works against Cloudflare's network. Tests never
        // call it: EMBEDDER=test selects the deterministic test embedder, so
        // unit tests and CI need no network and no Cloudflare login.
        remoteBindings: false,
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, EMBEDDER: "test", WRITE_LIMIT_PER_MINUTE: "100000", READ_LIMIT_PER_MINUTE: "100000", CONFIRMATION_KEY: "test-only-confirmation-key-for-vitest-0123456789", STRIPE_SECRET_KEY: "sk_test_vitest", STRIPE_WEBHOOK_SECRET: "whsec_vitest", STRIPE_PRICE_PRO: "price_pro_test", STRIPE_PRICE_TEAM: "price_team_test", CHATGPT_LISTING: "false" } },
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
      // Dropping a database makes Postgres checkpoint, which is slow after a test file that
      // made many scratch copies to plant bugs in (test/security-gaps.test.ts).
      hookTimeout: 60_000,
    },
  };
});
