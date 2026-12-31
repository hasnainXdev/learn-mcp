import { describe, expect, it } from "vitest";

// Rules about the SHAPE of the server, checked by reading its source. They keep the
// row-level security guarantee from being undone by an ordinary-looking change: the
// policies protect the rows only if every query reaches the database through forTenant.

const sources = import.meta.glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
// src/widgets/built.ts is GENERATED (React and ext-apps bundled into strings), not code anyone wrote or reviews.
// The screens' own source is widgets/*.tsx, outside src, and runs in the browser, never touching the database.
const files = Object.entries(sources)
  .map(([path, text]) => ({ path: path.replace("../", ""), text }))
  .filter((file) => file.path !== "src/widgets/built.ts");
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
    // The four draft tools keep their data in the user's Durable Object (src/state/user-object.ts); only submit_draft touches Neon, and it uses forTenant.
    // update_company_playbook reaches Neon through src/skills/playbook.ts, which calls forTenant for it.
    // Seven tools query the sales tables themselves (the new one, show_order_form, lists the form's customers
    // and products), and the three search tools (search_sales_policy,
    // find_products, add_policy_document) use the queries in src/search. The two settings tools reach
    // Neon through src/settings.ts, which calls forTenant for them.
    // generate_sales_report and confirm_report reach Neon through src/reports/start.ts and src/tasks/tasks.ts (forTenant).
    // list_recent_events reaches Neon through src/events/store.ts (forTenant).
    // list_audit_log reaches Neon through src/security/audit.ts (forTenant).
    expect(usesDb.length).toBe(30);
    for (const path of usesDb) {
      const source = code(files.find((f) => f.path === path)?.text ?? "");
      expect(source, path).toMatch(/\bforTenant\(|from\s+["']\.\.\/(settings|skills\/playbook|state\/user-object|reports\/start|tasks\/tasks|events\/store|security\/audit|billing\/(usage|store))["']/);
    }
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
    expect(codeWhere(/\blogFailure\(/, (path) => path !== "src/log.ts").sort()).toEqual([
      "src/billing/webhook.ts",
      "src/db.ts",
      "src/events/methods.ts",
      "src/events/queue.ts",
      "src/imports/consumer.ts",
      "src/mcp-auth.ts",
      "src/reports/run.ts",
      "src/security/audit.ts",
      "src/security/guard.ts",
      "src/settings.ts",
      "src/tasks/methods.ts",
      "src/tasks/tasks.ts",
      "src/tools/get-report-status.ts",
      "src/tools/invite-member.ts",
      "src/tools/list-company-members.ts",
      "src/tools/list-my-companies.ts",
      "src/tools/remove-member.ts",
      "src/tools/request-upgrade.ts",
    ]);
  });

  it("only the sign-in code and src/members.ts read the sign-in database (D1 has no row-level security)", () => {
    // D1 cannot enforce a company, so every query on it must bind the company
    // itself. Keeping those queries in two files makes that reviewable.
    expect(codeWhere(/\benv\.DB\b/).sort()).toEqual(["src/auth.ts", "src/members.ts"]);
    expect(codeWhere(/["'`][^"'`]*\bfrom\s+member\b/i, (path) => path !== "src/members.ts")).toEqual([]);
  });

  it("tenant names are built only by the helpers in src/tenant.ts", () => {
    // No other file may assemble an "org:<id>:..." name by hand.
    expect(codeWhere(/["'`]org:/, (path) => path !== "src/tenant.ts")).toEqual([]);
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

  it("the migrations contain no view and only the one narrow webhook SECURITY DEFINER function", () => {
    for (const [path, text] of Object.entries(migrations)) {
      const body = text.replace(/--.*$/gm, "");
      expect(body, path).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(MATERIALIZED\s+)?VIEW/i);
      const definers = (body.match(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION[\s\S]*?\$\$[\s\S]*?\$\$/gi) ?? []).filter((fn) => /SECURITY\s+DEFINER/i.test(fn));
      for (const fn of definers) {
        expect(fn, path).toMatch(/lookup_checkout_company/);
        expect(fn, path).toMatch(/session_user\s*<>\s*'stockroom_app'/i);
      }
      expect(definers.length, path).toBeLessThanOrEqual(1);
    }
  });
});

describe("the tenant router: no tool knows which tier it is using", () => {
  const toolSide = (path: string) => path.startsWith("src/tools/") || path.startsWith("src/sales/");

  it("no tool or query module mentions a tier, a database binding or the tenants table", () => {
    expect(codeWhere(/\.(tier|database)\b|\{[^{}]*\b(tier|database)\b[^{}]*\}\s*[,)=]|\bHYPERDRIVE\w*|\btenants\b|\blookupTenant\b|\bconnectionStringFor\b/, toolSide)).toEqual([]);
  });

  it("only src/db.ts and the router touch a Hyperdrive binding", () => {
    expect(codeWhere(/\bHYPERDRIVE\w*/, (path) => path !== "src/db.ts" && path !== "src/tenant-router.ts" && path !== "src/identity.ts")).toEqual([]);
  });

  it("only src/db.ts reads the tenants table, and no source file writes to it", () => {
    expect(codeWhere(/\bFROM\s+tenants\b/i, (path) => path !== "src/db.ts")).toEqual([]);
    expect(codeWhere(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+tenants\b/i)).toEqual([]);
  });

  it("the tenants migration forces row-level security, gives its policy both clauses and grants read only", () => {
    const migrations = import.meta.glob<string>("../db/migrations/*.sql", { query: "?raw", import: "default", eager: true });
    const text = Object.entries(migrations).find(([path]) => path.includes("0009_"))?.[1] ?? "";
    expect(text).not.toBe("");
    expect(text).toMatch(/ALTER TABLE tenants ENABLE ROW LEVEL SECURITY/);
    expect(text).toMatch(/ALTER TABLE tenants FORCE\s+ROW LEVEL SECURITY/);
    expect(text).toMatch(/USING\s+\(org_id = current_setting\('app\.tenant_id', true\)\)/);
    expect(text).toMatch(/WITH CHECK \(org_id = current_setting\('app\.tenant_id', true\)\)/);
    expect(text.replace(/--.*$/gm, "")).toMatch(/GRANT SELECT ON tenants TO stockroom_app;/);
    expect(text.replace(/--.*$/gm, "")).not.toMatch(/GRANT\s+(INSERT|UPDATE|DELETE|ALL)/i);
  });
});

describe("company settings, memberships and invitations", () => {
  it("only src/settings.ts touches the settings cache, and every key is built by tenantKey", () => {
    expect(codeWhere(/\bSETTINGS_KV\b/)).toEqual(["src/settings.ts"]);
    const settings = code(files.find((f) => f.path === "src/settings.ts")?.text ?? "");
    expect(settings).toMatch(/tenantKey\(/);
    // No key written by hand: the first argument of get, put and delete is never a string.
    expect(settings).not.toMatch(/SETTINGS_KV\.(get|put|delete)\(\s*["'`]/);
  });

  it("only the sign-in code and src/members.ts read or change the member and invitation tables", () => {
    const allowed = new Set(["src/auth.ts", "src/mcp-auth.ts", "src/members.ts"]);
    expect(codeWhere(/model:\s*["'](member|invitation)["']/, (path) => !allowed.has(path))).toEqual([]);
  });

  it("no tool reads the sign-in database or Better Auth itself", () => {
    const tools = (path: string) => path.startsWith("src/tools/");
    expect(codeWhere(/\benv\.DB\b|from\s+["']\.\.\/auth["']|\$context/, tools)).toEqual([]);
  });

  it("every tool that changes who is in the company or its settings checks the role itself", () => {
    for (const name of ["invite-member", "remove-member", "update-company-settings"]) {
      const source = code(files.find((f) => f.path === `src/tools/${name}.ts`)?.text ?? "");
      expect(source, name).toMatch(/role !== "admin"/);
      expect(source, name).toMatch(/forbidden\(/);
    }
  });

  it("the settings migration forces row-level security, has both policy clauses and grants no DELETE", () => {
    const migrations = import.meta.glob<string>("../db/migrations/*.sql", { query: "?raw", import: "default", eager: true });
    const text = Object.entries(migrations).find(([path]) => path.includes("0010_"))?.[1] ?? "";
    expect(text).not.toBe("");
    expect(text).toMatch(/ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY/);
    expect(text).toMatch(/ALTER TABLE company_settings FORCE\s+ROW LEVEL SECURITY/);
    expect(text).toMatch(/USING\s+\(org_id = current_setting\('app\.tenant_id', true\)\)/);
    expect(text).toMatch(/WITH CHECK \(org_id = current_setting\('app\.tenant_id', true\)\)/);
    expect(text.replace(/--.*$/gm, "")).toMatch(/GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;/);
  });
});

// Step 16: rules that keep the security work from being undone by an ordinary-looking change.
const widgetSources = import.meta.glob<string>("../widgets/**/*.tsx", { query: "?raw", import: "default", eager: true });

describe("security rules", () => {
  it("no code forwards a user's token: the tool context holds none, and nothing sends an Authorization header", () => {
    expect(codeWhere(/authInfo\??\.token\b/)).toEqual([]);
    // The server's own credentials are used for what it calls (the Workers AI binding, signed webhooks); never a user's.
    expect(codeWhere(/["'`]authorization["'`]\s*:|headers\.set\(\s*["']authorization/i, (path) => path !== "src/mcp-auth.ts")).toEqual([]);
    expect(files.find((f) => f.path === "src/mcp-auth.ts")?.text).toMatch(/token:\s*""/);
  });

  it("every tool is registered through the gate: secureTools runs before the first registration", () => {
    const server = files.find((f) => f.path === "src/server.ts")?.text ?? "";
    const gate = server.indexOf("secureTools(server);");
    const firstTool = server.search(/\bregister\w+Tool\(server\)/);
    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(firstTool);
    // Only server.ts builds the McpServer, so no second server can skip the gate.
    expect(codeWhere(/new McpServer\(/)).toEqual(["src/server.ts"]);
  });

  it("the destructive tools ask for confirmation before they act", () => {
    for (const name of ["remove-member", "approve-report", "bulk-import-orders"]) {
      const source = files.find((f) => f.path === `src/tools/${name}.ts`)?.text ?? "";
      expect(source, name).toMatch(/requireConfirmation\(/);
      // The confirmation comes before the write limit is spent and before anything is written.
      expect(source.indexOf("requireConfirmation("), name).toBeLessThan(source.search(/checkWriteLimit\(caller\)|removeMember\(caller|forTenant\(/));
    }
  });

  it("no screen puts text into the page as HTML", () => {
    const offenders = Object.entries(widgetSources)
      .filter(([, text]) => /dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(text))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });

  it("secrets are read only where they are used, and never written to a result or a log", () => {
    // BETTER_AUTH_SECRET: auth.ts and the webhook key derivation. CONFIRMATION_KEY: confirm.ts only.
    expect(codeWhere(/\bCONFIRMATION_KEY\b/).sort()).toEqual(["src/security/confirm.ts"]);
    expect(codeWhere(/\bBETTER_AUTH_SECRET\b/).sort()).toEqual(["src/auth.ts", "src/events/webhook.ts"]);
    expect(codeWhere(/\bSTRIPE_SECRET_KEY\b|\bSTRIPE_WEBHOOK_SECRET\b/).sort()).toEqual(["src/billing/stripe.ts"]);
    expect(codeWhere(/console\.[a-z]+\([^)]*(SECRET|KEY|TOKEN|PASSWORD)/i)).toEqual([]);
  });
});

describe("billing boundaries (step 20)", () => {
  it("only src/billing/stripe.ts reads Stripe keys, and only src/billing/webhook.ts verifies signatures", () => {
    expect(codeWhere(/\bSTRIPE_SECRET_KEY\b|\bSTRIPE_WEBHOOK_SECRET\b/).sort()).toEqual(["src/billing/stripe.ts"]);
    expect(codeWhere(/\bverifyStripeSignature\(/).sort()).toEqual(["src/billing/stripe.ts", "src/billing/webhook.ts"]);
  });

  it("the company usage counter is touched only through src/billing/usage.ts", () => {
    expect(codeWhere(/\bcompanyUsage\(|\bconsumeCompanyUsage\(/).sort()).toEqual(["src/billing/usage.ts", "src/state/company-usage.ts"]);
    expect(codeWhere(/idFromName\(/).sort()).toEqual(["src/state/company-usage.ts", "src/state/user-object.ts"]);
  });

  it("every tool call goes through the plan check in the gate", () => {
    const guard = files.find((f) => f.path === "src/security/guard.ts")?.text ?? "";
    expect(guard).toMatch(/checkCompanyPlan\(/);
    expect(guard.indexOf("checkCompanyPlan(")).toBeLessThan(guard.indexOf("result = await handler("));
  });
});
