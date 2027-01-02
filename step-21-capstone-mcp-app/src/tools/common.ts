import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { forTenant, withDatabaseErrors } from "../db";
import { getIdentity, type HasAuthInfo, type Identity } from "../identity";
import { toolError } from "../tool-errors";
import { confirmationInput } from "../security/confirm";

export { z, forTenant, withDatabaseErrors, getIdentity, confirmationInput };
export type { CallToolResult, HasAuthInfo, Identity };

export function ok(structuredContent: Record<string, unknown>, text?: string): CallToolResult {
  return {
    content: [{ type: "text", text: text ?? JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

export function requireManager(caller: Identity): CallToolResult | null {
  if (caller.role !== "manager") return toolError("Only company managers can do this. Ask a manager.");
  return null;
}

export async function confirmAction(
  ctx: HasAuthInfo & { mcpReq: { elicitInput: Function } },
  message: string,
): Promise<boolean> {
  try {
    const result = await (ctx as any).mcpReq.elicitInput({ message, requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Confirm" } }, required: ["confirm"] } }, { relatedRequestId: (ctx as any).mcpReq.id });
    return result.action === "accept" && result.content?.confirm === true;
  } catch {
    return false;
  }
}
