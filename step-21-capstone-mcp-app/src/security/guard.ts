import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { getIdentity, type HasAuthInfo, type Identity } from "../identity";
import { logToolCall } from "../log";
import { inSpan } from "../observability";
import { forbidden, toolError } from "../tool-errors";
import { outcomeOf, recordAudit, type Outcome } from "./audit";
import { SCOPE_ADMIN, scopesOf, TOOL_SCOPES, UNTRUSTED_OUTPUT_TOOLS } from "./scopes";
import { markUntrusted } from "./untrusted";

type Handler = (args: unknown, ctx: ServerContext) => Promise<unknown> | unknown;
interface ToolConfig {
  annotations?: { readOnlyHint?: boolean };
}

export function secureTools(server: McpServer): void {
  const original = server.registerTool.bind(server) as unknown as (name: string, config: ToolConfig, handler: Handler) => unknown;
  (server as unknown as { registerTool: typeof original }).registerTool = (name, config, handler) =>
    original(name, config, guarded(name, config, handler));
}

function guarded(name: string, config: ToolConfig, handler: Handler): Handler {
  return async (args, ctx) => {
    let caller: Identity;
    try {
      caller = getIdentity(ctx as HasAuthInfo);
    } catch {
      return toolError("This request has no verified identity, so nothing was done.");
    }
    const started = Date.now();
    return inSpan(`tool ${name}`, { "tool.name": name, "tenant.org": caller.orgId, "tenant.user": caller.userId, "tenant.role": caller.role }, async () => {
      const finish = async (outcome: Outcome, result: unknown, errorType?: string) => {
        await recordAudit(ctx as HasAuthInfo, caller, name, outcome);
        logToolCall({ org: caller.orgId, user: caller.userId, tool: name, outcome, ...(errorType ? { errorType } : {}), durationMs: Date.now() - started, requestId: caller.requestId });
        return result;
      };

      const need = TOOL_SCOPES[name];
      if (!need || !scopesOf(caller.role).includes(need)) {
        return finish(
          "denied",
          forbidden(
            need === SCOPE_ADMIN
              ? "only company managers can use this tool. You are a staff member in this company. Ask a manager."
              : "your role in this company does not allow this tool.",
          ),
          "denied",
        );
      }

      let result: unknown;
      try {
        result = await handler(args, ctx);
      } catch (error) {
        await finish("failed", undefined, "exception");
        throw error;
      }
      const outcome = outcomeOf(result);
      const marked = UNTRUSTED_OUTPUT_TOOLS.has(name) ? markUntrusted(result) : result;
      return finish(outcome, marked, outcome === "error" ? "tool_error" : undefined);
    });
  };
}
