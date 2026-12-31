import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { checkCompanyPlan } from "../billing/usage";
import { getIdentity, type HasAuthInfo, type Identity } from "../identity";
import { checkReadLimit } from "../state/user-object";
import { logFailure, logToolCall } from "../log";
import { inSpan } from "../observability";
import { forbidden, toolError } from "../tool-errors";
import { outcomeOf, recordAudit, type Outcome } from "./audit";
import { SCOPE_ADMIN, scopesOf, TOOL_SCOPES, UNTRUSTED_OUTPUT_TOOLS } from "./scopes";
import { markUntrusted } from "./untrusted";

// ONE GATE AROUND EVERY TOOL. createServer() calls secureTools(server) before it registers
// anything, and from then on every tool's handler is wrapped, so a new tool cannot forget a rule:
//
//   1. SCOPE     the tool's scope (scopes.ts) must be one the caller's CURRENT role grants. A tool
//                with no entry in the table is refused. (The tool's own role check and row-level
//                security are the other guards, so a bug in one is not a breach.)
//   2. PLAN      the company's current plan and monthly usage (billing/usage.ts) are checked here;
//                get_my_plan and request_upgrade are the two billing tools exempt from the limit.
//   3. RATE      read-only tools are limited per person here (write tools limit themselves, after
//                their own role check, so a refused call does not use up a write).
//   4. AUDIT     one row per call: who, which tool, how it ended. Never arguments or results.
//   5. UNTRUSTED results that can carry text people wrote are marked as data (untrusted.ts).
//   6. LOG + SPAN each call is one span ("tool <name>") and one structured log line (log.ts).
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
    const started = Date.now();
    // The one span and the one log line for this call. The span's attributes are ids and names only.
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
              ? "only company admins can use this tool. You are a member of this company. Ask an admin."
              : "your role in this company does not allow this tool.",
          ),
          "denied",
        );
      }

      let planError: Awaited<ReturnType<typeof checkCompanyPlan>>;
      try {
        planError = await checkCompanyPlan(ctx as HasAuthInfo, caller, name);
      } catch (error) {
        // Fail closed: with no plan to check, nothing runs.
        logFailure("billing: could not check the plan", error);
        return finish("failed", toolError("Could not check your company's plan: the sales database is temporarily unavailable. Nothing was done. Try again in a moment."), "tool_error");
      }
      if (planError) return finish("limited", planError, "limited");

      if (readOnly) {
        const limited = await checkReadLimit(caller);
        if (limited) return finish("limited", limited, "limited");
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
