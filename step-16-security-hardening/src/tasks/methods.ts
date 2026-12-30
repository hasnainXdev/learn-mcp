import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../identity";
import { logFailure } from "../log";
import { cancelTask, isConfirmed, loadRun, sendConfirmation, taskView, unknownTask, CONFIRM_KEY } from "./tasks";

// The three methods the Tasks extension adds: tasks/get, tasks/update and tasks/cancel. The SDK
// has no built-in handler for them (it treats a task as an experimental core feature of an older
// protocol), so they are registered here as custom methods. Each reads the company and person
// from the verified token, like a tool does; the taskId is the only thing the client names.
const taskId = z.string().regex(/^[0-9a-f-]{36}$/, "taskId is the id the task was created with.");
const getParams = z.object({ taskId }).loose();
const updateParams = z.object({ taskId }).loose();
const cancelParams = z.object({ taskId }).loose();

// A database failure is the server's, not the client's: say so without any detail.
async function guarded<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    logFailure(`tasks: could not ${what}`, error);
    throw new ProtocolError(ProtocolErrorCode.InternalError, `Could not ${what}: the sales database is temporarily unavailable. Try again in a moment.`);
  }
}

export function registerTaskMethods(server: McpServer): void {
  server.server.setRequestHandler("tasks/get", { params: getParams }, (params, ctx) =>
    guarded("read the task", async () => {
      const caller = getIdentity(ctx);
      const row = await loadRun(ctx, caller, params.taskId);
      if (!row) throw unknownTask();
      return taskView(row, caller);
    }),
  );

  server.server.setRequestHandler("tasks/update", { params: updateParams }, (params, ctx) =>
    guarded("update the task", async () => {
      // The SDK lifts inputResponses out of the params into ctx.mcpReq.inputResponses (bare answers
      // keyed by the names we gave in inputRequests). Only the answer to our question is read.
      const answer = (ctx.mcpReq.inputResponses as Record<string, unknown> | undefined)?.[CONFIRM_KEY];
      if (answer !== undefined) {
        await sendConfirmation(ctx, params.taskId, isConfirmed(answer));
      } else {
        // Nothing to apply, but still prove the task is the caller's own, so a guessed id is refused.
        const caller = getIdentity(ctx);
        const row = await loadRun(ctx, caller, params.taskId);
        if (!row || row.user_id !== caller.userId) throw unknownTask();
      }
      return {};
    }),
  );

  server.server.setRequestHandler("tasks/cancel", { params: cancelParams }, (params, ctx) =>
    guarded("cancel the task", async () => {
      await cancelTask(ctx, params.taskId);
      return {};
    }),
  );
}
