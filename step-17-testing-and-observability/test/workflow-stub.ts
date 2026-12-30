import { env } from "cloudflare:workers";

// A stand-in for the SALES_REPORT Workflow binding, so a tool test can see what a tool asked of
// the Workflow without running one. The Workflow's own logic is tested in test/reports.test.ts
// by running it with a stand-in "step".
export interface WorkflowCalls {
  created: { id: string; params: unknown }[];
  events: { id: string; type: string; payload: unknown }[];
  terminated: string[];
  failCreate: boolean;
  state: string;
}

export function installWorkflowStub(): WorkflowCalls {
  const calls: WorkflowCalls = { created: [], events: [], terminated: [], failCreate: false, state: "running" };
  Object.defineProperty(env, "SALES_REPORT", {
    value: {
      create: async (options: { id: string; params: unknown }) => {
        if (calls.failCreate) throw new Error("workflow unavailable");
        calls.created.push(options);
        return { id: options.id };
      },
      get: async (id: string) => ({
        id,
        sendEvent: async (event: { type: string; payload: unknown }) => void calls.events.push({ id, ...event }),
        status: async () => ({ status: calls.state }),
        terminate: async () => void calls.terminated.push(id),
      }),
    },
    configurable: true,
    writable: true,
  });
  return calls;
}
