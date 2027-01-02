import type { Role } from "../identity";

export const SCOPE_READ = "stockroom:read";
export const SCOPE_WRITE = "stockroom:write";
export const SCOPE_ADMIN = "stockroom:admin";
export type Scope = typeof SCOPE_READ | typeof SCOPE_WRITE | typeof SCOPE_ADMIN;

const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  staff: [SCOPE_READ, SCOPE_WRITE],
  manager: [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN],
};

export const scopesOf = (role: Role): readonly Scope[] => ROLE_SCOPES[role];

export const TOOL_SCOPES: Record<string, Scope> = {
  list_products: SCOPE_READ,
  list_stock_movements: SCOPE_READ,
  list_suppliers: SCOPE_READ,
  list_purchase_orders: SCOPE_READ,
  get_inventory_kpis: SCOPE_READ,
  get_company_settings: SCOPE_READ,
  get_company_playbook: SCOPE_READ,
  list_my_companies: SCOPE_READ,
  view_reorder_form: SCOPE_READ,
  receive_stock: SCOPE_WRITE,
  create_purchase_order: SCOPE_WRITE,
  approve_purchase_order: SCOPE_WRITE,
  cancel_purchase_order: SCOPE_WRITE,
  list_company_members: SCOPE_ADMIN,
  invite_member: SCOPE_ADMIN,
  remove_member: SCOPE_ADMIN,
  update_company_settings: SCOPE_ADMIN,
  update_company_playbook: SCOPE_ADMIN,
  list_audit_log: SCOPE_ADMIN,
};

export const UNTRUSTED_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
  "list_products",
  "list_stock_movements",
  "list_suppliers",
  "list_purchase_orders",
  "get_company_playbook",
  "list_company_members",
  "list_audit_log",
  "view_reorder_form",
]);
