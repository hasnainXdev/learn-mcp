import type { Role } from "../identity";

// SCOPES PER TOOL: the first of two independent guards (the second is the role check inside
// each tool and, for data, row-level security in the database: "defense in depth").
//
// Why scopes are not read from the token: Claude and ChatGPT ask for the standard sign-in
// scopes, so a token says nothing about what this person may do in this company. The role
// lives in the database and is re-read on every request (src/mcp-auth.ts), so the scopes
// are DERIVED from that fresh role. A demotion therefore takes away the admin scope on the
// very next call, which a scope baked into a one-hour token could not do.
//
// The SDK's requireScopes() checks the scopes in the token and answers a missing one with an
// HTTP 403 challenge that sends the client back through sign-in to ask for more. That fits
// scopes the user can grant themselves; it does not fit a role an admin grants, and it has no
// notion of "per tool". So this server uses its own small gate (guard.ts) and leaves
// requireScopes unused. What requireScopes would have left to us (the role check against the
// database) is exactly the part this file builds on.
export const SCOPE_READ = "stockroom:read";
export const SCOPE_WRITE = "stockroom:write";
export const SCOPE_ADMIN = "stockroom:admin";
export type Scope = typeof SCOPE_READ | typeof SCOPE_WRITE | typeof SCOPE_ADMIN;

const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  member: [SCOPE_READ, SCOPE_WRITE],
  admin: [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN],
};

export const scopesOf = (role: Role): readonly Scope[] => ROLE_SCOPES[role];

// What each tool needs. A tool missing from this table is refused (fail closed), and
// test/security-hardening.test.ts fails if a registered tool is missing from it.
export const TOOL_SCOPES: Record<string, Scope> = {
  // read
  describe_schema: SCOPE_READ,
  answer_business_question: SCOPE_READ,
  compare_designs: SCOPE_READ,
  list_orders: SCOPE_READ,
  get_sales_summary: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  search_sales_policy: SCOPE_READ,
  find_products: SCOPE_READ,
  get_company_playbook: SCOPE_READ,
  get_my_plan: SCOPE_READ,
  view_draft: SCOPE_READ,
  get_import_status: SCOPE_READ,
  get_report_status: SCOPE_READ,
  show_order_form: SCOPE_READ,
  show_report_task: SCOPE_READ,
  show_dashboard: SCOPE_READ,
  list_recent_events: SCOPE_READ,
  // write, any member
  create_order: SCOPE_WRITE,
  add_to_draft: SCOPE_WRITE,
  clear_draft: SCOPE_WRITE,
  submit_draft: SCOPE_WRITE,
  bulk_import_orders: SCOPE_WRITE,
  start_sales_report: SCOPE_WRITE,
  generate_sales_report: SCOPE_WRITE,
  confirm_report: SCOPE_WRITE,
  // company admins only
  list_company_members: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  update_company_settings: SCOPE_ADMIN,
  update_company_playbook: SCOPE_ADMIN,
  add_policy_document: SCOPE_ADMIN,
  approve_report: SCOPE_ADMIN,
  request_upgrade: SCOPE_ADMIN,
  list_audit_log: SCOPE_ADMIN,
};

// Tools whose results can carry text that people outside the company, or people in it,
// wrote: customer and product names, a member's display name, a policy passage, a
// playbook, an import row's reason, an event's customer. The guard marks their results as
// untrusted (untrusted.ts).
export const UNTRUSTED_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  "answer_business_question",
  "list_orders",
  "get_sales_summary",
  "find_products",
  "search_sales_policy",
  "get_company_playbook",
  "list_company_members",
  "list_recent_events",
  "get_import_status",
  "get_report_status",
  "view_draft",
  "list_audit_log",
  "show_dashboard",
]);
