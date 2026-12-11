import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Gives the test database the same tables as the real one.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
