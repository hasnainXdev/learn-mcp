import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the Workers runtime, using the same wrangler.jsonc as
// `npm run dev`. Miniflare needs a local address for Hyperdrive to start; each
// test file replaces the binding with its own Postgres clone (test/use-test-database.ts).
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgres://nobody:nobody@127.0.0.1:1/unused";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-only-better-auth-secret-for-vitest-0123456789",
            CONFIRMATION_KEY: "test-only-confirmation-key-for-vitest-0123456789",
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts", "./test/use-test-database.ts"],
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
