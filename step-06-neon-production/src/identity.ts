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
// - no tool, resource or prompt takes a user or company id as input

// The name of the access token claim that carries the company the user chose
// when they connected. Namespaced, as OAuth access token claims should be.
export const ORG_CLAIM = "https://stockroom.example/org_id";

// Roles a company member can have. The organization plugin also ships an
// "owner" role, but nobody is given it: the person who creates a company is an
// admin (see creatorRole in auth.ts).
export const ROLES = ["member", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const identitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(ROLES),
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
