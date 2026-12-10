// How the company reaches the database, in one place, with no imports, so the
// Worker (src/db.ts) and the command-line scripts (seed, tests) set it the same way.
//
// Row-level security policies on every business table read this setting:
//   USING (org_id = current_setting('app.tenant_id', true))
// so a query sees, and may write, only the rows of the company set here. If no
// company is set the setting is NULL, "org_id = NULL" is never true, and the
// query sees nothing: the database fails closed.
//
// The third argument, true, makes the setting last until the END OF THE
// TRANSACTION and no longer ("is_local"). That is what makes it safe behind a
// connection pool (Hyperdrive): the connection goes back to the pool with the
// company already forgotten, so the next request cannot inherit it. A setting
// made with false would stay on the connection and could be read by whoever
// borrows it next (book lesson 19.9). The company is a bound parameter, never
// pasted into the SQL.
export const TENANT_SETTING = "app.tenant_id";
export const SET_TENANT_SQL = "SELECT set_config('app.tenant_id', $1::text, true)";
