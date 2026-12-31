// A search that fails when a business query has no org_id filter.
//
// Row-level security hides other companies' rows even from a query that forgets
// its WHERE org_id = $1, so a test that only looks at what comes back cannot tell
// that the filter is missing (the data matrix passes). This reads the SOURCE of
// the queries instead: every SQL string that touches a business table must filter by the
// caller's company ($1), or be an INSERT that writes the company first.
//
// It is a heuristic, not a SQL parser: it finds SQL written as ordinary strings
// and template literals. SQL assembled from pieces at run time can slip past it,
// which is why the other check (running every query as a role that bypasses
// row-level security) exists too.

const BUSINESS_TABLES = ["audit_log", "customers", "categories", "products", "orders", "order_items", "flat_sales", "tenants", "company_settings", "policy_documents", "policy_passages", "company_playbooks", "draft_submissions", "imports", "import_rows", "reports", "event_outbox", "event_subscriptions", "event_deliveries"];

export interface Finding {
  file: string;
  sql: string;
  why: string;
}

// Source with comments removed, so a comment that mentions a table is not read as a query.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

export function findUnscopedQueries(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const literals = withoutComments(source).match(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g) ?? [];

  for (const literal of literals) {
    const sql = literal.slice(1, -1);
    if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql)) continue;

    const touches = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:staging\\.)?(?:${BUSINESS_TABLES.join("|")})\\b`, "i");
    if (!touches.test(sql)) continue;

    // The company filter: "org_id = $1" (also "o.org_id = $1::text").
    const filtered = /\borg_id\s*=\s*\$1\b/i.test(sql);
    // A plain INSERT ... VALUES that writes the company first: (org_id, ...) VALUES ($1, ...).
    const insertsCompany = /\bINSERT\s+INTO\b[^;]*?\(\s*org_id\s*,[^;]*?\bVALUES\s*\(\s*\$1\b/i.test(sql);
    // An INSERT ... SELECT also READS tables, so it needs the filter too.
    const readsRows = /\bSELECT\b/i.test(sql);

    if (filtered || (insertsCompany && !readsRows)) continue;
    findings.push({
      file,
      sql: sql.replace(/\s+/g, " ").trim().slice(0, 140),
      why: "touches a business table without filtering by the caller's company (org_id = $1)",
    });
  }
  return findings;
}
