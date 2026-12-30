import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Who is calling a tool, and in which company. This file is the only thing the
// tools import about identity. It is small on purpose: the heavy part that
// verifies tokens and reads the membership table is in mcp-auth.ts and is only
// loaded for /mcp requests.
//
// The rules (see AGENTS.md, "Multi-tenancy"):
// - the user and the company come from the verified access token
// - the role comes from the membership table, looked up on every request
// - the tier comes from the server's own tenants table, never from the caller
// - no tool, resource or prompt takes a user or company id as input

// The name of the access token claim that carries the company the user chose
// when they connected. Namespaced, as OAuth access token claims should be.
export const ORG_CLAIM = "https://stockroom.example/org_id";

// Roles a company member can have. The organization plugin also ships an
// "owner" role, but nobody is given it: the person who creates a company is an
// admin (see creatorRole in auth.ts).
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

// How a company's data is kept apart (see TENANCY.md): "shared" tables with
// row-level security, or a "dedicated" Neon database for an enterprise company.
// Only the tenant router (step 7, build step 4) acts on the tier; tools never do.
export const TIERS = ["shared", "dedicated"] as const;

// What `database` holds when the tenants table could not be read for this request
// (the shared database is down, or a dedicated binding is missing). The request
// still goes ahead, so tools/list works and a tool call gets its usual "temporarily
// unavailable" tool error, but the router refuses to open ANY database for it: it
// fails closed instead of guessing a tier.
export const UNRESOLVED_DATABASE = "UNRESOLVED";
export type Tier = (typeof TIERS)[number];

// The tenant context: who is calling, for which company, with what rights, and
// on which tier. It is built ONCE per request (mcp-auth.ts) and handed to every
// tool, resource and prompt, so no handler works any of it out for itself.
export const identitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(ROLES),
  tier: z.enum(TIERS),
  // The NAME of the Hyperdrive binding that holds this company's data
  // ("HYPERDRIVE" for the shared database). Only the tenant router reads it, and
  // it comes from the server's own tenants table, never from a caller. Tools do
  // not use it: test/architecture.test.ts fails the build if one mentions it.
  database: z.string().regex(/^(HYPERDRIVE(_[A-Z0-9_]{1,40})?|UNRESOLVED)$/),
  // One id per request. It ties together this request's log lines and, later,
  // the queue messages, Workflow runs, tasks and events it starts (TenantEnvelope).
  requestId: z.string().min(1),
});
export type Identity = z.infer<typeof identitySchema>;

// A member row's role is a comma-separated list. "owner" is treated as "admin"
// (nobody is given it, but it must never mean less than admin).
export function roleOf(stored: string): Role | undefined {
  const names = stored.split(",").map((name) => name.trim());
  if (names.includes("admin") || names.includes("owner")) return "admin";
  if (names.includes("member")) return "member";
  return undefined;
}

// The part of a tool, resource or prompt handler's second argument we read.
export interface HasAuthInfo {
  http?: { authInfo?: AuthInfo };
}

// The identity of the caller, for use inside any tool, resource or prompt handler:
//
//   async (args, ctx) => { const { userId, orgId, role } = getIdentity(ctx); ... }
//
// /mcp refuses requests without a verified identity before a handler runs, so a
// missing identity here means the server is wired wrongly. It throws, and the
// handler never carries on as an anonymous user.
export function getIdentity(ctx: HasAuthInfo): Identity {
  const parsed = identitySchema.safeParse(ctx.http?.authInfo?.extra);
  if (!parsed.success) throw new Error("This request has no verified identity.");
  return parsed.data;
}
