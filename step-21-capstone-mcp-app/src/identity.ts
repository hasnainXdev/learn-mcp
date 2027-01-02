import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Who is calling a tool, and for which company. Built once per request in
// src/mcp-auth.ts from the verified access token and the current membership row,
// then handed to every tool, resource and prompt.
//
// - the user and the company come from the verified access token
// - the role is re-read from the membership table on every request
// - no tool, resource or prompt ever takes a company or user id as input

export const ORG_CLAIM = "https://stockroom.example/org_id";

// Stockroom Inventory's two roles: staff work the stockroom, managers approve
// purchase orders and change company settings. Better Auth's organization
// plugin stores "admin" for the creator and "member" for invited people; both
// names are accepted here and mapped to the product's own vocabulary.
export const ROLES = ["staff", "manager"] as const;
export type Role = (typeof ROLES)[number];

export const identitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(ROLES),
  requestId: z.string().min(1),
});
export type Identity = z.infer<typeof identitySchema>;

export function roleOf(stored: string): Role | undefined {
  const names = stored.split(",").map((name) => name.trim());
  if (names.includes("manager") || names.includes("admin") || names.includes("owner")) return "manager";
  if (names.includes("staff") || names.includes("member")) return "staff";
  return undefined;
}

export interface HasAuthInfo {
  http?: { authInfo?: AuthInfo };
}

// /mcp refuses requests without a verified identity before a handler runs.
// A missing identity here means the server is wired wrongly: throw, never
// carry on as an anonymous caller.
export function getIdentity(ctx: HasAuthInfo): Identity {
  const parsed = identitySchema.safeParse(ctx.http?.authInfo?.extra);
  if (!parsed.success) throw new Error("This request has no verified identity.");
  return parsed.data;
}
