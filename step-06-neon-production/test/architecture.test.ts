import { describe, expect, it } from "vitest";

// Rules about the SHAPE of the server, checked by reading its source. They keep the
// row-level security guarantee from being undone by an ordinary-looking change: the
// policies protect the rows only if every query reaches the database through forTenant.

const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
const files = Object.entries(sources).map(([path, text]) => ({ path: path.replace("../", ""), text }));
const where = (pattern: RegExp, scope: (path: string) => boolean = () => true) =>
  files.filter((file) => scope(file.path) && pattern.test(file.text)).map((file) => file.path);

// Comments may talk about all of this; only code counts.
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const codeWhere = (pattern: RegExp, scope: (path: string) => boolean = () => true) =>
  files.filter((file) => scope(file.path) && pattern.test(code(file.text))).map((file) => file.path);

describe("how the code reaches the database", () => {
  it("only src/db.ts imports the Postgres driver", () => {
    // (src/sales/*.ts take a client as an argument; they import only its TYPE.)
    expect(codeWhere(/^import\s+(?!type\b)[^\n]*from\s+["']pg["']/m)).toEqual(["src/db.ts"]);
  });

  it("no tool imports the driver, a bare connection or a transaction helper", () => {
    const tools = (path: string) => path.startsWith("src/tools/");
    expect(codeWhere(/from\s+["']pg["']/, tools)).toEqual([]);
    expect(codeWhere(/\bwithClient\b/, tools)).toEqual([]);
    expect(codeWhere(/\b(readOnly|readWrite|inTransaction)\b/, tools)).toEqual([]);
  });

  it("every tool that reads business data does it through forTenant", () => {
    const usesDb = codeWhere(/from\s+["']\.\.\/db["']/, (path) => path.startsWith("src/tools/"));
    expect(usesDb.length).toBe(6);
    for (const path of usesDb) expect(code(files.find((f) => f.path === path)?.text ?? ""), path).toMatch(/\bforTenant\(/);
  });

  it("only src/db.ts opens a transaction", () => {
    expect(codeWhere(/["'`]\s*BEGIN\b/i, (path) => path !== "src/db.ts")).toEqual([]);
  });

  it("only src/tenant.ts names the company setting, and only src/db.ts uses it", () => {
    expect(codeWhere(/set_config|app\.tenant_id/, (path) => path !== "src/tenant.ts")).toEqual([]);
    expect(codeWhere(/SET_TENANT_SQL/)).toEqual(["src/db.ts", "src/tenant.ts"]);
  });

  it("nothing writes a raw error to the logs: rows must not reach them", () => {
    // Failures are logged through logFailure (src/log.ts), which keeps only their kind.
    expect(codeWhere(/\bconsole\./, (path) => path !== "src/log.ts")).toEqual([]);
    expect(codeWhere(/\blogFailure\(/, (path) => path !== "src/log.ts").sort()).toEqual(["src/db.ts", "src/mcp-auth.ts", "src/tools/list-company-members.ts"]);
  });

  it("the company only ever comes from the verified identity, never from a tool's input", () => {
    for (const file of files.filter((f) => f.path.startsWith("src/tools/"))) {
      // Input schemas are the z.object({...}) blocks; none may declare these keys.
      const schema = code(file.text).match(/const inputSchema = [\s\S]*?\n\}\)/)?.[0] ?? "";
      expect(schema, file.path).not.toMatch(/\b(org_id|orgId|tenant|company|user_id|userId)\s*:/);
    }
  });
});

describe("what the policies and roles are built from", () => {
  const migrations = import.meta.glob<string>("../db/migrations/*.sql", { query: "?raw", import: "default", eager: true });
  const sql = (name: string) => Object.entries(migrations).find(([path]) => path.includes(name))?.[1] ?? "";

  it("migration 0008 forces row-level security and gives every policy both USING and WITH CHECK", () => {
    const text = sql("0008_");
    const enabled = text.match(/ENABLE ROW LEVEL SECURITY/g) ?? [];
    const forced = text.match(/FORCE\s+ROW LEVEL SECURITY/g) ?? [];
    const policies = text.match(/CREATE POLICY/g) ?? [];
    const withCheck = text.match(/WITH CHECK \(org_id = current_setting\('app\.tenant_id', true\)\)/g) ?? [];
    expect([enabled.length, forced.length, policies.length, withCheck.length]).toEqual([6, 6, 6, 6]);
    expect(text).not.toMatch(/WITH CHECK \(true\)/i);
    // For all roles: no "TO <role>" on any policy.
    expect(text).not.toMatch(/CREATE POLICY[^;]*\bTO\b/i);
  });

  it("the migrations contain no SECURITY DEFINER function and no view", () => {
    for (const [path, text] of Object.entries(migrations)) {
      const body = text.replace(/--.*$/gm, "");
      expect(body, path).not.toMatch(/SECURITY\s+DEFINER/i);
      expect(body, path).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(MATERIALIZED\s+)?VIEW/i);
    }
  });
});
