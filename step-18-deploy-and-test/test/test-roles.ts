// The names of the roles the test Postgres is set up with. No imports, so both the
// Node-side setup (global-setup.ts) and the tests inside the Workers runtime can use it.
//
// The test Postgres's built-in admin is a SUPERUSER, and a superuser skips every
// row-level security policy, even a forced one. So the test run makes its own
// owner, a role like a real application owner that does NOT skip them, and runs the
// migrations as that role. (On Neon the owner, neondb_owner, does have BYPASSRLS;
// the tests are stricter than production on purpose, so that FORCE is really tested.)
export const TEST_OWNER_ROLE = "stockroom_owner";
