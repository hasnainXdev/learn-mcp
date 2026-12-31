import { describe, expect, it } from "vitest";
import { MAX_MONTHS, monthPages, periodProblem } from "../src/reports/period";
import { buildReport, type MonthPart } from "../src/reports/report";
import { runReport, type RunStep, type StepConfig } from "../src/reports/run";
import { addMember, createUser, removeMember, setRole } from "./auth-helpers";
import { asOwner } from "./db-helpers";
import { buildWorld, call, text, type Person } from "./tenancy/world";
import { installWorkflowStub } from "./workflow-stub";

// Step 13: the sales report is a durable Workflow. The tests run the Workflow's logic with a
// stand-in for Cloudflare's "step" (which saves each step's result, and can fail a step on
// purpose), and the three tools with a stand-in for the Workflow binding.

const world = await buildWorld();
const { A, B } = world;
const workflow = installWorkflowStub();
const FROM = "2026-01-01";
const TO = "2026-03-31";

// ---- a stand-in for the Workflow's step ------------------------------------------------
// Like Cloudflare's: a step that finished returns its saved result and does not run again;
// a step that throws is run again (up to the limit in its config).
interface FakeOptions {
  // Throws AFTER the step's work was done, once: the worst moment for a retry.
  crashOnce?: string[];
  // Throws every time: the retries run out.
  alwaysFail?: string[];
  approval?: () => Promise<unknown> | unknown;
  timeout?: boolean;
  beforeWait?: () => Promise<void>;
  saved?: Map<string, unknown>;
}
function fakeStep(options: FakeOptions = {}) {
  const saved = options.saved ?? new Map<string, unknown>();
  const ran: string[] = [];
  const crashed = new Set<string>();
  const step: RunStep = {
    async do<T>(name: string, configOrCallback: StepConfig | (() => Promise<T>), maybeCallback?: () => Promise<T>): Promise<T> {
      const callback = (typeof configOrCallback === "function" ? configOrCallback : maybeCallback) as () => Promise<T>;
      if (saved.has(name)) return saved.get(name) as T;
      for (let attempt = 1; ; attempt++) {
        ran.push(name);
        try {
          if (options.alwaysFail?.includes(name)) throw new Error("simulated: database unavailable");
          const result = await callback();
          if (options.crashOnce?.includes(name) && !crashed.has(name)) {
            crashed.add(name);
            throw new Error("simulated: crashed after the work was done");
          }
          saved.set(name, result);
          return result;
        } catch (error) {
          if (attempt >= 4) throw error;
        }
      }
    },
    async waitForEvent<T>() {
      await options.beforeWait?.();
      if (options.timeout) throw new Error("timed out");
      return { payload: (await options.approval?.()) as T };
    },
  };
  return { step, saved, ran };
}

// ---- data helpers ----------------------------------------------------------------------
async function newRun(who: { orgId: string; userId: string }, from = FROM, to = TO, db: "shared" | "dedicated" = "shared") {
  const runId = crypto.randomUUID();
  const run = (c: import("pg").Client) => c.query("INSERT INTO reports (org_id, run_id, user_id, period_from, period_to) VALUES ($1, $2, $3, $4, $5)", [who.orgId, runId, who.userId, from, to]);
  await (db === "shared" ? asOwner(run) : world.enterprise.admin(run));
  return { envelope: { orgId: who.orgId, userId: who.userId, requestId: "test-request" }, runId, from, to };
}
type Row = { status: string; current_step: string; reason: string | null; approved_by: string | null; report: { total: { orders: number; revenue: number } } | null };
const rowOf = async (orgId: string, runId: string, db: "shared" | "dedicated" = "shared"): Promise<Row> => {
  const read = async (c: import("pg").Client) => (await c.query("SELECT status, current_step, reason, approved_by, report FROM reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0] as Row;
  return db === "shared" ? asOwner(read) : world.enterprise.admin(read);
};
const countOf = async (orgId: string, runId: string) => asOwner(async (c) => (await c.query("SELECT count(*)::int AS n FROM reports WHERE org_id = $1 AND run_id = $2", [orgId, runId])).rows[0].n as number);
const truth = (orgId: string, db: "shared" | "dedicated" = "shared") => {
  const read = async (c: import("pg").Client) =>
    (
      await c.query(
        `SELECT count(DISTINCT o.order_id)::int AS orders, round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue
           FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3`,
        [orgId, FROM, TO],
      )
    ).rows[0] as { orders: number; revenue: number };
  return db === "shared" ? asOwner(read) : world.enterprise.admin(read);
};
// A fresh person in company A, so changing their role never disturbs another test.
async function freshPerson(role: "member" | "admin") {
  const user = await createUser();
  await addMember(A.orgId, user.userId, role);
  return { userId: user.userId, orgId: A.orgId, email: user.email } satisfies Person;
}
const approvalBy = (userId: string) => () => ({ approvedBy: userId });

describe("the report's period", () => {
  it("splits a period into calendar months, keeping only the days inside it", () => {
    expect(monthPages("2026-01-15", "2026-03-10")).toEqual([
      { month: "2026-01", from: "2026-01-15", to: "2026-01-31" },
      { month: "2026-02", from: "2026-02-01", to: "2026-02-28" },
      { month: "2026-03", from: "2026-03-01", to: "2026-03-10" },
    ]);
    expect(monthPages("2026-02-05", "2026-02-05")).toEqual([{ month: "2026-02", from: "2026-02-05", to: "2026-02-05" }]);
    expect(monthPages("2026-01-01", "2026-12-31")).toHaveLength(12);
    expect(monthPages("2024-02-01", "2024-02-29")[0].to).toBe("2024-02-29");
  });

  it("refuses a period that is backwards, in the future or longer than 13 months", () => {
    expect(periodProblem("2026-03-01", "2026-01-01", "2026-12-25")).toMatch(/after to/);
    expect(periodProblem("2026-01-01", "2027-01-01", "2026-12-25")).toMatch(/future/);
    expect(monthPages("2025-01-01", "2026-02-28").length).toBeGreaterThan(MAX_MONTHS);
    expect(periodProblem("2025-01-01", "2026-02-28", "2026-12-25")).toMatch(/more than 13/);
    expect(periodProblem("2025-12-01", "2026-11-30", "2026-12-25")).toBeUndefined();
  });
});

describe("adding the pages up", () => {
  it("merges months into totals, products and customers, and gives the same report for the same pages", () => {
    const part = (month: string, rev: number): MonthPart => ({
      month,
      orders: 2,
      revenue: rev,
      products: [{ product: "Tea", category: "Grocery", units: 3, revenue: rev }],
      customers: [{ customer: "Asha", orders: 2, revenue: rev }],
    });
    const parts = [part("2026-01", 10.1), part("2026-02", 20.2)];
    const report = buildReport({ from: FROM, to: TO }, parts);
    expect(report.total).toEqual({ orders: 4, revenue: 30.3 });
    expect(report.top_products).toEqual([{ product: "Tea", category: "Grocery", units: 6, revenue: 30.3 }]);
    expect(report.top_customers).toEqual([{ customer: "Asha", orders: 4, revenue: 30.3 }]);
    expect(report.by_month.map((m) => m.month)).toEqual(["2026-01", "2026-02"]);
    expect(buildReport({ from: FROM, to: TO }, parts)).toEqual(report);
  });
});

describe("the Workflow run", () => {
  it("reads one step per month, saves the report, waits for approval, then publishes, and the numbers match the database", async () => {
    const run = await newRun(A.admin);
    let waiting: Row | undefined;
    const { step, ran } = fakeStep({
      approval: approvalBy(A.admin.userId),
      // While the run waits, the report is already saved and the row says so.
      beforeWait: async () => void (waiting = await rowOf(A.orgId, run.runId)),
    });
    expect(await runReport(run, step)).toEqual({ status: "published" });
    expect(ran).toEqual(["check-starter", "check-plan", "read-2026-01", "read-2026-02", "read-2026-03", "compute-report", "save-report", "publish"]);
    expect(waiting?.status).toBe("awaiting_approval");
    expect(waiting?.current_step).toBe("waiting for approval");

    const row = await rowOf(A.orgId, run.runId);
    expect(row).toMatchObject({ status: "published", approved_by: A.admin.userId, reason: null });
    expect(row.report?.total).toEqual(await truth(A.orgId));
    expect(row.report?.total.orders).toBeGreaterThan(0);
  });

  it("is safe to retry: a step that crashes after its work was done is run again and leaves one report with the same numbers", async () => {
    const run = await newRun(A.admin);
    const { step, ran } = fakeStep({ crashOnce: ["read-2026-02", "save-report", "publish"], approval: approvalBy(A.admin.userId) });
    expect(await runReport(run, step)).toEqual({ status: "published" });
    expect(ran.filter((n) => n === "save-report")).toHaveLength(2);
    expect(ran.filter((n) => n === "read-2026-02")).toHaveLength(2);
    expect(await countOf(A.orgId, run.runId)).toBe(1);
    expect((await rowOf(A.orgId, run.runId)).report?.total).toEqual(await truth(A.orgId));
  });

  it("resumes after a restart: steps that already finished are not run again", async () => {
    const run = await newRun(A.admin);
    const first = fakeStep({ alwaysFail: ["read-2026-02"], approval: approvalBy(A.admin.userId) });
    await expect(runReport(run, first.step)).rejects.toThrow();
    expect(first.saved.has("read-2026-01")).toBe(true);
    expect((await rowOf(A.orgId, run.runId)).status).toBe("failed");
    // The same run again, with the saved results (what Cloudflare does after a redeploy), and the database back.
    const second = fakeStep({ saved: first.saved, approval: approvalBy(A.admin.userId) });
    second.saved.delete("mark-failed");
    expect(await runReport(run, second.step)).toEqual({ status: "published" });
    expect(second.ran).not.toContain("read-2026-01");
    expect(second.ran).not.toContain("check-starter");
    expect(second.ran).toContain("read-2026-02");
  });

  it("ends as failed, with a reason the model can read, when a step still fails after its retries", async () => {
    const run = await newRun(A.admin);
    const { step } = fakeStep({ alwaysFail: ["read-2026-03"] });
    await expect(runReport(run, step)).rejects.toThrow(/database unavailable/);
    const row = await rowOf(A.orgId, run.runId);
    expect(row.status).toBe("failed");
    expect(row.reason).toMatch(/read-2026-03/);
    expect(row.reason).not.toMatch(/postgres|password|simulated/i);
  });

  it("expires when nobody approves in time", async () => {
    const run = await newRun(A.admin);
    const { step } = fakeStep({ timeout: true });
    expect(await runReport(run, step)).toEqual({ status: "expired" });
    expect(await rowOf(A.orgId, run.runId)).toMatchObject({ status: "expired" });
  });

  it("refuses an approval that is not the shape approve_report sends", async () => {
    const run = await newRun(A.admin);
    for (const bad of [undefined, {}, { approvedBy: "x y" }, "yes"]) {
      const fresh = await newRun(A.admin);
      const result = await runReport(fresh, fakeStep({ approval: () => bad }).step);
      expect(result.status, JSON.stringify(bad)).toBe("refused");
      expect((await rowOf(A.orgId, fresh.runId)).status).toBe("refused");
    }
    expect((await rowOf(A.orgId, run.runId)).status).toBe("running");
  });

  describe("authority at run time", () => {
    it("does not publish when the approver was demoted after approving", async () => {
      const starter = await freshPerson("admin");
      const approver = await freshPerson("admin");
      const run = await newRun(starter);
      // The approval is sent while the approver is an admin; by the time the run wakes, they are not.
      const { step } = fakeStep({ approval: async () => (await setRole(A.orgId, approver.userId, "member"), { approvedBy: approver.userId }) });
      const result = await runReport(run, step);
      expect(result).toMatchObject({ status: "refused" });
      const row = await rowOf(A.orgId, run.runId);
      expect(row).toMatchObject({ status: "refused", approved_by: null });
      expect(row.reason).toMatch(/no longer an admin/);
    });

    it("does not publish when the approver was removed from the company", async () => {
      const approver = await freshPerson("admin");
      const run = await newRun(A.admin);
      const { step } = fakeStep({ approval: async () => (await removeMember(A.orgId, approver.userId), { approvedBy: approver.userId }) });
      expect(await runReport(run, step)).toMatchObject({ status: "refused" });
      expect((await rowOf(A.orgId, run.runId)).reason).toMatch(/no longer a member/);
    });

    it("does not publish when the person who started the report was removed", async () => {
      const starter = await freshPerson("member");
      const run = await newRun(starter);
      const { step } = fakeStep({ approval: async () => (await removeMember(A.orgId, starter.userId), { approvedBy: A.admin.userId }) });
      expect(await runReport(run, step)).toMatchObject({ status: "refused" });
      const row = await rowOf(A.orgId, run.runId);
      expect(row).toMatchObject({ status: "refused", approved_by: null });
      expect(row.reason).toMatch(/started this report is no longer a member/);
    });

    it("does not even read the data when the starter has left before the run begins", async () => {
      const starter = await freshPerson("member");
      const run = await newRun(starter);
      await removeMember(A.orgId, starter.userId);
      const { step, ran } = fakeStep({ approval: approvalBy(A.admin.userId) });
      expect(await runReport(run, step)).toMatchObject({ status: "refused" });
      expect(ran).toEqual(["check-starter"]);
      expect((await rowOf(A.orgId, run.runId)).report).toBeNull();
    });

    it("does not accept an approver who is only a member (the event named a member)", async () => {
      const run = await newRun(A.admin);
      const { step } = fakeStep({ approval: approvalBy(A.member.userId) });
      expect(await runReport(run, step)).toMatchObject({ status: "refused" });
      expect((await rowOf(A.orgId, run.runId)).status).toBe("refused");
    });

    it("does not accept an approver from another company, even by their id", async () => {
      const run = await newRun(A.admin);
      expect(await runReport(run, fakeStep({ approval: approvalBy(B.admin.userId) }).step)).toMatchObject({ status: "refused" });
    });
  });

  describe("tenant isolation", () => {
    it("reads only its own company's rows, in the company's own database", async () => {
      const a = await newRun(A.admin);
      const b = await newRun(B.admin, FROM, TO, "dedicated");
      await runReport(a, fakeStep({ approval: approvalBy(A.admin.userId) }).step);
      await runReport(b, fakeStep({ approval: approvalBy(B.admin.userId) }).step);
      const rowA = await rowOf(A.orgId, a.runId);
      const rowB = await rowOf(B.orgId, b.runId, "dedicated");
      expect(rowA.report?.total).toEqual(await truth(A.orgId));
      expect(rowB.report?.total).toEqual(await truth(B.orgId, "dedicated"));
      expect(JSON.stringify(rowA.report)).not.toMatch(/Bravo Secret/);
    });

    it("a run whose envelope names the wrong company changes nothing of another company's", async () => {
      // A row belongs to A. A run that claims company B cannot see or change it (row-level security).
      const run = await newRun(A.admin);
      const forged = { ...run, envelope: { ...run.envelope, orgId: B.orgId, userId: B.admin.userId } };
      await runReport(forged, fakeStep({ approval: approvalBy(B.admin.userId) }).step).catch(() => undefined);
      expect((await rowOf(A.orgId, run.runId)).status).toBe("running");
    });
  });
});

describe("start_sales_report", () => {
  it("answers at once with a run id, records the run, and starts the Workflow with the tenant envelope", async () => {
    const before = workflow.created.length;
    const reply = await call(A.admin, "start_sales_report", { from: FROM, to: TO });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    const out = reply.result?.structuredContent as { run_id: string; status: string; months: number };
    expect(out).toMatchObject({ status: "started", months: 3 });
    expect(workflow.created).toHaveLength(before + 1);
    expect(workflow.created.at(-1)).toEqual({
      id: out.run_id,
      params: { envelope: { orgId: A.orgId, userId: A.admin.userId, requestId: expect.any(String) }, runId: out.run_id, from: FROM, to: TO },
    });
    expect(await rowOf(A.orgId, out.run_id)).toMatchObject({ status: "running", current_step: "starting" });
  });

  it("lets a member start a report", async () => {
    const reply = await call(A.member, "start_sales_report", { from: FROM, to: TO });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
  });

  it("refuses a bad period, and a company or user in the input, without starting anything", async () => {
    const before = workflow.created.length;
    const bad = [
      { from: TO, to: FROM },
      { from: "2026-01-01", to: "2999-01-01" },
      { from: "2025-01-01", to: "2026-06-30" },
      { from: "2026-02-30", to: "2026-03-01" },
      { from: FROM },
      { from: FROM, to: TO, org_id: B.orgId },
      { from: FROM, to: TO, user_id: B.admin.userId },
    ];
    for (const args of bad) {
      const reply = await call(A.admin, "start_sales_report", args);
      expect(reply.result?.isError ?? reply.error !== undefined, JSON.stringify(args)).toBeTruthy();
    }
    expect(workflow.created).toHaveLength(before);
  });

  it("says so, and records the run as failed, when the Workflow could not be started", async () => {
    workflow.failCreate = true;
    try {
      const reply = await call(A.admin, "start_sales_report", { from: FROM, to: TO });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toMatch(/could not be created/);
    } finally {
      workflow.failCreate = false;
    }
    const latest = await asOwner(async (c) => (await c.query("SELECT status, reason FROM reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [A.orgId])).rows[0]);
    expect(latest).toMatchObject({ status: "failed" });
  });
});

describe("get_report_status", () => {
  it("shows the step while it runs, and a summary once the report is saved", async () => {
    const started = await call(A.admin, "start_sales_report", { from: FROM, to: TO });
    const runId = (started.result?.structuredContent as { run_id: string }).run_id;
    const running = (await call(A.admin, "get_report_status", { run_id: runId })).result?.structuredContent as { run: { status: string; finished: boolean; summary?: unknown; workflow?: string } };
    expect(running.run).toMatchObject({ status: "running", finished: false, workflow: "running" });
    expect(running.run.summary).toBeUndefined();

    const params = workflow.created.at(-1)?.params as Parameters<typeof runReport>[0];
    await runReport(params, fakeStep({ approval: approvalBy(A.admin.userId) }).step);
    const done = await call(A.admin, "get_report_status", { run_id: runId });
    const run = (done.result?.structuredContent as { run: { status: string; finished: boolean; summary: { total: { orders: number; revenue: number }; by_month: unknown[] } } }).run;
    expect(run).toMatchObject({ status: "published", finished: true });
    expect(run.summary.total).toEqual(await truth(A.orgId));
    expect(run.summary.by_month).toHaveLength(3);
    expect(text(done)).toMatch(/published/);
  });

  it("lets any member of the company see the company's runs, and marks the ones they started", async () => {
    const started = await call(A.admin, "start_sales_report", { from: FROM, to: TO });
    const runId = (started.result?.structuredContent as { run_id: string }).run_id;
    const seen = (await call(A.member, "get_report_status", { run_id: runId })).result?.structuredContent as { run: { started_by_you: boolean } };
    expect(seen.run.started_by_you).toBe(false);
    const list = (await call(A.member, "get_report_status")).result?.structuredContent as { recent: { run_id: string }[] };
    expect(list.recent.map((r) => r.run_id)).toContain(runId);
    expect(list.recent.length).toBeLessThanOrEqual(5);
  });

  it("says 'not found' for another company's run, a made-up id, or a malformed one", async () => {
    const started = await call(A.admin, "start_sales_report", { from: FROM, to: TO });
    const runId = (started.result?.structuredContent as { run_id: string }).run_id;
    for (const id of [runId, "00000000-0000-4000-8000-000000000000"]) {
      const reply = await call(B.admin, "get_report_status", { run_id: id });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toMatch(/No report run/);
    }
    expect((await call(A.admin, "get_report_status", { run_id: "not-an-id" })).result?.isError ?? true).toBeTruthy();
  });
});

describe("approve_report", () => {
  const startOne = async (who: Person = A.admin) => {
    const started = await call(who, "start_sales_report", { from: FROM, to: TO });
    return (started.result?.structuredContent as { run_id: string }).run_id;
  };
  const setStatus = (runId: string, status: string) => asOwner((c) => c.query("UPDATE reports SET status = $3 WHERE org_id = $1 AND run_id = $2", [A.orgId, runId, status]));

  it("sends the approval event, with the approver taken from the token", async () => {
    const runId = await startOne();
    await setStatus(runId, "awaiting_approval");
    const reply = await call(A.admin, "approve_report", { run_id: runId });
    expect(reply.result?.isError, text(reply)).not.toBe(true);
    expect(workflow.events.at(-1)).toEqual({ id: runId, type: "report-approval", payload: { approvedBy: A.admin.userId } });
  });

  it("refuses a member with a 403 and sends nothing", async () => {
    const runId = await startOne(A.member);
    await setStatus(runId, "awaiting_approval");
    const events = workflow.events.length;
    const reply = await call(A.member, "approve_report", { run_id: runId });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/Forbidden \(403\)/);
    expect(workflow.events).toHaveLength(events);
  });

  it("says what to do when the report is not ready, or no longer approvable", async () => {
    const runId = await startOne();
    const events = workflow.events.length;
    expect(text(await call(A.admin, "approve_report", { run_id: runId }))).toMatch(/still being built/);
    for (const status of ["refused", "expired", "failed"]) {
      await setStatus(runId, status);
      expect(text(await call(A.admin, "approve_report", { run_id: runId }))).toMatch(new RegExp(`is ${status} and can no longer be approved`));
    }
    await setStatus(runId, "published");
    const again = await call(A.admin, "approve_report", { run_id: runId });
    expect(again.result?.isError).not.toBe(true);
    expect(text(again)).toMatch(/already published/);
    expect(workflow.events).toHaveLength(events);
  });

  it("does not know another company's run", async () => {
    const runId = await startOne();
    await setStatus(runId, "awaiting_approval");
    const reply = await call(B.admin, "approve_report", { run_id: runId });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toMatch(/No report run/);
  });
});
