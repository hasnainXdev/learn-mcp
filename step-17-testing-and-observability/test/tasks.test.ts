import { describe, expect, it } from "vitest";
import { runReport, type RunStep, type StepConfig } from "../src/reports/run";
import { TASKS_EXTENSION } from "../src/tasks/tasks";
import { addMember, createUser, removeMember } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { buildWorld, call, raw, text, type Person } from "./tenancy/world";
import { installWorkflowStub } from "./workflow-stub";

// Step 14: the report run is also an MCP task. These tests drive the real Worker (so the
// extension's methods, capability check and tenant checks are the real ones) with a stand-in
// for the Workflow binding, and run the Workflow's logic with a stand-in for its "step".

const world = await buildWorld();
const { A, B } = world;
const workflow = installWorkflowStub();
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };

interface Message {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}
async function rpc(who: Person, method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = TASKS): Promise<Message> {
  const answer = await raw(who, method, params, { capabilities });
  const data = answer.body.split("\n").find((line) => line.startsWith("data:"));
  return JSON.parse(data ? data.slice(5).trim() : answer.body) as Message;
}

// A run row as the Workflow would leave it.
async function plantRun(who: Person, fields: { status: string; step?: string; done?: number; total?: number; reason?: string; report?: unknown; from?: string; to?: string; db?: "shared" | "dedicated" }) {
  const runId = crypto.randomUUID();
  const run = (c: import("pg").Client) =>
    c.query(
      "INSERT INTO reports (org_id, run_id, user_id, period_from, period_to, status, current_step, steps_done, steps_total, reason, report) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)",
      [who.orgId, runId, who.userId, fields.from ?? "2026-01-01", fields.to ?? "2026-03-31", fields.status, fields.step ?? "x", fields.done ?? 0, fields.total ?? 0, fields.reason ?? null, fields.report ? JSON.stringify(fields.report) : null],
    );
  await (fields.db === "dedicated" ? world.enterprise.admin(run) : asOwner(run));
  return runId;
}
const REPORT = {
  period: { from: "2026-01-01", to: "2026-03-31" },
  total: { orders: 10, revenue: 1000 },
  by_month: [{ month: "2026-01", orders: 10, revenue: 1000 }],
  top_products: [{ product: "Cooking Oil 1L", category: "Grocery", units: 5, revenue: 500 }],
  top_customers: [{ customer: "Asha Traders", orders: 2, revenue: 400 }],
};
const statusOf = (runId: string) => asOwner(async (c) => (await c.query("SELECT status, reason FROM reports WHERE run_id = $1", [runId])).rows[0] as { status: string; reason: string | null });

describe("the extension", () => {
  it("is advertised in server/discover", async () => {
    const message = await rpc(A.admin, "server/discover", {});
    expect(message.error, JSON.stringify(message)).toBeUndefined();
    expect(JSON.stringify(message.result)).toContain(TASKS_EXTENSION);
  });
});

describe("generate_sales_report", () => {
  it("answers a client that supports Tasks with a task handle, and records the run first", async () => {
    workflow.created.length = 0;
    const message = await rpc(A.admin, "tools/call", { name: "generate_sales_report", arguments: { from: "2026-01-01", to: "2026-03-31" } });
    expect(message.error, JSON.stringify(message)).toBeUndefined();
    const result = message.result as { resultType: string; task: { taskId: string; status: string; ttlMs: number; pollIntervalMs: number } };
    expect(result.resultType).toBe("task");
    expect(result.task.status).toBe("working");
    expect(result.task.pollIntervalMs).toBeGreaterThan(0);
    // The handle IS the Workflow instance id, and the run carries the tenant envelope.
    expect(workflow.created.map((c) => c.id)).toEqual([result.task.taskId]);
    expect(JSON.stringify(workflow.created[0].params)).toContain(A.admin.userId);
    expect((await statusOf(result.task.taskId)).status).toBe("running");
  });

  it("starts the same run the plain way for a client without Tasks, and says how to follow it", async () => {
    const reply = await call(A.admin, "generate_sales_report", { from: "2026-01-01", to: "2026-03-31" });
    expect(reply.result?.isError).not.toBe(true);
    const out = reply.result?.structuredContent as { run_id: string; tasks_supported: boolean };
    expect(out.tasks_supported).toBe(false);
    expect(text(reply)).toMatch(/does not support MCP Tasks/);
    expect(text(reply)).toContain(out.run_id);
  });

  it("refuses a bad period and unknown fields like start_sales_report", async () => {
    expect((await call(A.admin, "generate_sales_report", { from: "2026-03-31", to: "2026-01-01" })).result?.isError).toBe(true);
    expect((await call(A.admin, "generate_sales_report", { from: "2026-01-01", to: "2026-03-31", org_id: B.orgId })).result?.isError ?? true).toBeTruthy();
  });
});

describe("tasks/get", () => {
  it("maps each run status to a task status", async () => {
    const working = await plantRun(A.admin, { status: "running", step: "reading 2026-02", done: 2, total: 3 });
    const w = (await rpc(A.admin, "tasks/get", { taskId: working })).result as { status: string; statusMessage: string; taskId: string };
    expect(w).toMatchObject({ taskId: working, status: "working" });
    expect(w.statusMessage).toMatch(/2 of 3 months/);

    const ready = await plantRun(A.admin, { status: "awaiting_approval", report: REPORT });
    const c = (await rpc(A.admin, "tasks/get", { taskId: ready })).result as { status: string; result: { content: { text: string }[]; structuredContent: { published: boolean; total: { orders: number } } } };
    expect(c.status).toBe("completed");
    expect(c.result.structuredContent.published).toBe(false);
    expect(c.result.structuredContent.total.orders).toBe(10);
    expect(c.result.content[0].text).toMatch(/approve_report/);

    for (const status of ["refused", "expired", "failed"]) {
      const id = await plantRun(A.admin, { status, reason: `because ${status}` });
      const f = (await rpc(A.admin, "tasks/get", { taskId: id })).result as { status: string; error: { message: string } };
      expect(f.status).toBe("failed");
      expect(f.error.message).toContain(`because ${status}`);
    }
    const cancelled = await plantRun(A.admin, { status: "cancelled", reason: "Cancelled by the person who started it." });
    expect(((await rpc(A.admin, "tasks/get", { taskId: cancelled })).result as { status: string }).status).toBe("cancelled");
  });

  it("asks only the person who started the task a question (input_required)", async () => {
    const id = await plantRun(A.admin, { status: "awaiting_confirmation", from: "2025-01-01", to: "2026-01-31", total: 13 });
    const mine = (await rpc(A.admin, "tasks/get", { taskId: id })).result as { status: string; inputRequests: Record<string, { method: string; params: { message: string } }> };
    expect(mine.status).toBe("input_required");
    expect(mine.inputRequests.confirm.method).toBe("elicitation/create");
    expect(mine.inputRequests.confirm.params.message).toMatch(/13 months/);
    // A colleague in the same company sees the task working, with no question.
    const theirs = (await rpc(A.member, "tasks/get", { taskId: id })).result as { status: string; inputRequests?: unknown };
    expect(theirs.status).toBe("working");
    expect(theirs.inputRequests).toBeUndefined();
  });

  it("answers for a task from another company exactly as for a task that does not exist", async () => {
    const mineInA = await plantRun(A.admin, { status: "awaiting_approval", report: REPORT });
    const mineInB = await plantRun(B.admin, { status: "awaiting_approval", report: REPORT, db: "dedicated" });
    const missing = await rpc(B.admin, "tasks/get", { taskId: crypto.randomUUID() });
    const foreign = await rpc(B.admin, "tasks/get", { taskId: mineInA });
    expect(foreign.error?.message).toBeDefined();
    expect(foreign).toEqual(missing);
    expect(JSON.stringify(foreign)).not.toContain(A.orgId);
    // And the other way round: B's task is not visible to A.
    expect((await rpc(A.admin, "tasks/get", { taskId: mineInB })).error?.message).toBe(missing.error?.message);
    // The real owner still reads it.
    expect((await rpc(B.admin, "tasks/get", { taskId: mineInB })).result?.status).toBe("completed");
  });

  it("refuses a taskId that is not an id", async () => {
    expect((await rpc(A.admin, "tasks/get", { taskId: "../../etc/passwd" })).error).toBeDefined();
  });
});

describe("tasks/cancel", () => {
  it("terminates the Workflow run and records the cancel", async () => {
    workflow.terminated.length = 0;
    const id = await plantRun(A.admin, { status: "running", step: "reading 2026-01", total: 3 });
    const answer = await rpc(A.admin, "tasks/cancel", { taskId: id });
    expect(answer.error).toBeUndefined();
    expect(workflow.terminated).toEqual([id]);
    expect(await statusOf(id)).toMatchObject({ status: "cancelled" });
    expect(((await rpc(A.admin, "tasks/get", { taskId: id })).result as { status: string }).status).toBe("cancelled");
    // A second cancel changes nothing and does not terminate again.
    await rpc(A.admin, "tasks/cancel", { taskId: id });
    expect(workflow.terminated).toEqual([id]);
  });

  it("does not cancel a finished task", async () => {
    workflow.terminated.length = 0;
    const id = await plantRun(A.admin, { status: "published", report: REPORT });
    await rpc(A.admin, "tasks/cancel", { taskId: id });
    expect((await statusOf(id)).status).toBe("published");
    expect(workflow.terminated).toEqual([]);
  });

  it("refuses a task from another company, and a colleague who is neither the starter nor an admin", async () => {
    workflow.terminated.length = 0;
    const id = await plantRun(A.admin, { status: "running", total: 3 });
    const foreign = await rpc(B.admin, "tasks/cancel", { taskId: id });
    expect(foreign).toEqual(await rpc(B.admin, "tasks/cancel", { taskId: crypto.randomUUID() }));
    expect(foreign.error).toBeDefined();
    const colleague = await rpc(A.member, "tasks/cancel", { taskId: id });
    expect(colleague.error?.message).toBe(foreign.error?.message);
    expect((await statusOf(id)).status).toBe("running");
    expect(workflow.terminated).toEqual([]);
    // An admin of the same company may.
    const memberRun = await plantRun(A.member, { status: "running", total: 3 });
    expect((await rpc(A.admin, "tasks/cancel", { taskId: memberRun })).error).toBeUndefined();
    expect((await statusOf(memberRun)).status).toBe("cancelled");
  });
});

describe("tasks/update and confirm_report", () => {
  it("sends the starter's answer to the waiting run as an event", async () => {
    workflow.events.length = 0;
    const id = await plantRun(A.admin, { status: "awaiting_confirmation", from: "2025-01-01", to: "2026-01-31", total: 13 });
    const answer = await rpc(A.admin, "tasks/update", { taskId: id, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } });
    expect(answer.error).toBeUndefined();
    expect(workflow.events).toEqual([{ id, type: "report-confirmation", payload: { confirmedBy: A.admin.userId, confirmed: true } }]);
    // Declining, or closing the form, is a no.
    await rpc(A.admin, "tasks/update", { taskId: id, inputResponses: { confirm: { action: "decline" } } });
    expect(workflow.events[1].payload).toEqual({ confirmedBy: A.admin.userId, confirmed: false });
  });

  it("refuses another company's task and a colleague's task, and ignores a task that is not waiting", async () => {
    workflow.events.length = 0;
    const id = await plantRun(A.admin, { status: "awaiting_confirmation", total: 13 });
    const body = { taskId: id, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } };
    const foreign = await rpc(B.admin, "tasks/update", body);
    expect(foreign).toEqual(await rpc(B.admin, "tasks/update", { ...body, taskId: crypto.randomUUID() }));
    expect(foreign.error).toBeDefined();
    expect((await rpc(A.member, "tasks/update", body)).error?.message).toBe(foreign.error?.message);
    const running = await plantRun(A.admin, { status: "running", total: 3 });
    expect((await rpc(A.admin, "tasks/update", { ...body, taskId: running })).error).toBeUndefined();
    expect(workflow.events).toEqual([]);
  });

  it("confirm_report does the same for a client without Tasks", async () => {
    workflow.events.length = 0;
    const id = await plantRun(A.admin, { status: "awaiting_confirmation", total: 13 });
    expect((await call(B.admin, "confirm_report", { run_id: id, confirm: true })).result?.isError).toBe(true);
    expect((await call(A.member, "confirm_report", { run_id: id, confirm: true })).result?.isError).toBe(true);
    expect(workflow.events).toEqual([]);
    const ok = await call(A.admin, "confirm_report", { run_id: id, confirm: false });
    expect(ok.result?.isError).not.toBe(true);
    expect(workflow.events[0].payload).toEqual({ confirmedBy: A.admin.userId, confirmed: false });
    const waiting = await plantRun(A.admin, { status: "running", total: 3 });
    expect((await call(A.admin, "confirm_report", { run_id: waiting, confirm: true })).result?.isError).toBe(true);
  });
});

describe("the screen's tool and the status tool", () => {
  it("show_report_task answers like get_report_status, with progress and the new statuses", async () => {
    const id = await plantRun(A.admin, { status: "awaiting_confirmation", total: 13 });
    const status = await call(A.admin, "get_report_status", { run_id: id });
    const shown = await call(A.admin, "show_report_task", { run_id: id });
    const run = (shown.result?.structuredContent as { run: { status: string; progress: { done: number; total: number } } }).run;
    expect(run.status).toBe("awaiting_confirmation");
    expect(run.progress).toEqual({ done: 0, total: 13 });
    expect(text(shown)).toBe(text(status));
    expect(text(shown)).toMatch(/confirm_report/);
    expect((await call(B.admin, "show_report_task", { run_id: id })).result?.isError).toBe(true);
  });
});

// ---- the Workflow's logic -------------------------------------------------------------------
interface FakeOptions {
  confirmation?: () => Promise<unknown> | unknown;
  confirmationTimesOut?: boolean;
  approval?: () => Promise<unknown> | unknown;
  beforeWait?: (name: string) => Promise<void>;
}
function fakeStep(options: FakeOptions = {}) {
  const saved = new Map<string, unknown>();
  const ran: string[] = [];
  const step: RunStep = {
    async do<T>(name: string, configOrCallback: StepConfig | (() => Promise<T>), maybeCallback?: () => Promise<T>): Promise<T> {
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as () => Promise<T>;
      if (saved.has(name)) return saved.get(name) as T;
      ran.push(name);
      const result = await callback();
      saved.set(name, result);
      return result;
    },
    async waitForEvent<T>(name: string) {
      ran.push(name);
      await options.beforeWait?.(name);
      if (name === "wait-for-confirmation") {
        if (options.confirmationTimesOut) throw new Error("timed out");
        return { payload: (await options.confirmation?.()) as T };
      }
      return { payload: (await options.approval?.()) as T };
    },
  };
  return { step, ran };
}

async function newRun(who: Person, from: string, to: string) {
  const runId = crypto.randomUUID();
  await asOwner((c) => c.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to) VALUES ($1, $2, $3, $4, $5)", [who.orgId, runId, who.userId, from, to]));
  return { envelope: { orgId: who.orgId, userId: who.userId, requestId: "t" }, runId, from, to };
}
const progressOf = (runId: string) => asOwner(async (c) => (await c.query("SELECT status, steps_done, steps_total FROM reports WHERE run_id = $1", [runId])).rows[0] as { status: string; steps_done: number; steps_total: number });

describe("the report Workflow with the confirmation step", () => {
  const BIG = ["2025-01-01", "2026-01-31"] as const; // 13 months
  const confirmYes = (who: Person) => ({ confirmation: () => ({ confirmedBy: who.userId, confirmed: true }), approval: () => ({ approvedBy: who.userId }) });

  it("asks for nothing and reports real progress for a report of a year or less", async () => {
    const params = await newRun(A.admin, "2026-01-01", "2026-03-31");
    const { step, ran } = fakeStep({ approval: () => ({ approvedBy: A.admin.userId }) });
    expect(await runReport(params, step)).toEqual({ status: "published" });
    expect(ran).not.toContain("request-confirmation");
    expect(await progressOf(params.runId)).toMatchObject({ status: "published", steps_done: 3, steps_total: 3 });
  });

  it("waits for the starter when the report covers more than a year, then goes on", async () => {
    const params = await newRun(A.admin, ...BIG);
    let seen = "";
    const { step } = fakeStep({ ...confirmYes(A.admin), beforeWait: async (name) => void (name === "wait-for-confirmation" && (seen = (await progressOf(params.runId)).status)) });
    expect(await runReport(params, step)).toEqual({ status: "published" });
    expect(seen).toBe("awaiting_confirmation");
    expect(await progressOf(params.runId)).toMatchObject({ status: "published", steps_done: 13, steps_total: 13 });
  });

  it("cancels the run when the starter says no", async () => {
    const params = await newRun(A.admin, ...BIG);
    const { step, ran } = fakeStep({ confirmation: () => ({ confirmedBy: A.admin.userId, confirmed: false }) });
    expect(await runReport(params, step)).toMatchObject({ status: "cancelled" });
    expect((await statusOf(params.runId)).status).toBe("cancelled");
    expect(ran.some((n) => n.startsWith("read-"))).toBe(false);
  });

  it("cancels the run when nobody answers in time", async () => {
    const params = await newRun(A.admin, ...BIG);
    const { step } = fakeStep({ confirmationTimesOut: true });
    expect(await runReport(params, step)).toMatchObject({ status: "cancelled" });
    expect((await statusOf(params.runId)).reason).toMatch(/Nobody confirmed/);
  });

  it("cancels the run when the answer comes from someone other than the starter", async () => {
    const params = await newRun(A.admin, ...BIG);
    const { step } = fakeStep({ confirmation: () => ({ confirmedBy: A.member.userId, confirmed: true }) });
    expect(await runReport(params, step)).toMatchObject({ status: "cancelled" });
    expect((await statusOf(params.runId)).reason).toMatch(/someone other than/);
    const bad = await newRun(A.admin, ...BIG);
    expect(await runReport(bad, fakeStep({ confirmation: () => ({ nonsense: true }) }).step)).toMatchObject({ status: "cancelled" });
  });

  it("cancels the run, and reads no orders, when the starter is removed while it waits", async () => {
    const boss = await createUser();
    const worker = await createUser();
    await addMember(boss.orgId, worker.userId, "admin");
    const who: Person = { userId: worker.userId, orgId: boss.orgId, email: worker.email };
    const params = await newRun(who, ...BIG);
    const { step, ran } = fakeStep({
      confirmation: () => ({ confirmedBy: worker.userId, confirmed: true }),
      beforeWait: async (name) => void (name === "wait-for-confirmation" && (await removeMember(boss.orgId, worker.userId))),
    });
    expect(await runReport(params, step)).toMatchObject({ status: "cancelled" });
    expect((await statusOf(params.runId)).reason).toMatch(/no longer a member/);
    expect(ran.some((n) => n.startsWith("read-"))).toBe(false);
  });

  it("does not undo a cancel that a client made while a step was still running", async () => {
    const params = await newRun(A.admin, "2026-01-01", "2026-03-31");
    const { step } = fakeStep({
      approval: () => ({ approvedBy: A.admin.userId }),
      beforeWait: async () => void (await rpc(A.admin, "tasks/cancel", { taskId: params.runId })),
    });
    await runReport(params, step);
    expect((await statusOf(params.runId)).status).toBe("cancelled");
  });
});
