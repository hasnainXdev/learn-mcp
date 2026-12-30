import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { getIdentity, type HasAuthInfo, type Identity } from "../identity";
import { checkReadLimit } from "../state/user-object";
import { forbidden, toolError } from "../tool-errors";
import { outcomeOf, recordAudit } from "./audit";
import { SCOPE_ADMIN, scopesOf, TOOL_SCOPES, UNTRUSTED_OUTPUT_TOOLS } from "./scopes";
import { markUntrusted } from "./untrusted";

// ONE GATE AROUND EVERY TOOL. createServer() calls secureTools(server) before it registers
// anything, and from then on every tool's handler is wrapped, so a new tool cannot forget a rule:
//
//   1. SCOPE     the tool's scope (scopes.ts) must be one the caller's CURRENT role grants. A tool
//                with no entry in the table is refused. (The tool's own role check and row-level
//                security are the other guards, so a bug in one is not a breach.)
//   2. RATE      read-only tools are limited per person here (write tools limit themselves, after
//                their own role check, so a refused call does not use up a write).
//   3. AUDIT     one row per call: who, which tool, how it ended. Never arguments or results.
//   4. UNTRUSTED results that can carry text people wrote are marked as data (untrusted.ts).
//
// registerTool is replaced on this one McpServer instance, which createServer builds per request.

type Handler = (args: unknown, ctx: ServerContext) => Promise<unknown> | unknown;
interface ToolConfig {
  annotations?: { readOnlyHint?: boolean };
}

export function secureTools(server: McpServer): void {
  const original = server.registerTool.bind(server) as unknown as (name: string, config: ToolConfig, handler: Handler) => unknown;
  // The cast is the price of wrapping an overloaded generic method: the wrapped handler has
  // exactly the arguments and result the SDK gave and expects.
  (server as unknown as { registerTool: typeof original }).registerTool = (name, config, handler) =>
    original(name, config, guarded(name, config, handler));
}

function guarded(name: string, config: ToolConfig, handler: Handler): Handler {
  const readOnly = config.annotations?.readOnlyHint === true;
  return async (args, ctx) => {
    let caller: Identity;
    try {
      caller = getIdentity(ctx as HasAuthInfo);
    } catch {
      return toolError("This request has no verified identity, so nothing was done.");
    }

    const need = TOOL_SCOPES[name];
    if (!need || !scopesOf(caller.role).includes(need)) {
      await recordAudit(ctx as HasAuthInfo, caller, name, "denied");
      return forbidden(
        need === SCOPE_ADMIN
          ? "only company admins can use this tool. You are a member of this company. Ask an admin."
          : "your role in this company does not allow this tool.",
      );
    }

    if (readOnly) {
      const limited = await checkReadLimit(caller);
      if (limited) {
        await recordAudit(ctx as HasAuthInfo, caller, name, "limited");
        return limited;
      }
    }

    let result: unknown;
    try {
      result = await handler(args, ctx);
    } catch (error) {
      await recordAudit(ctx as HasAuthInfo, caller, name, "failed");
      throw error;
    }
    await recordAudit(ctx as HasAuthInfo, caller, name, outcomeOf(result));
    return UNTRUSTED_OUTPUT_TOOLS.has(name) ? markUntrusted(result) : result;
  };
}
