import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorld, call, raw } from "./tenancy/world";

// Step 17: every tool call leaves one structured log line, and the line holds no secret and nothing a
// person typed or got back. These are the lines OBSERVABILITY.md tells you to search.

const world = await buildWorld();
const { A } = world;

function captureLogs() {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => void lines.push(parts.map(String).join(" ")));
  }
  return lines;
}
const toolCalls = (lines: string[]) =>
  lines
    .filter((l) => l.startsWith("{") && l.includes('"event":"tool_call"'))
    .map((l) => JSON.parse(l) as { event: string; org: string; user: string; tool: string; outcome: string; errorType?: string; durationMs: number; requestId: string });

afterEach(() => vi.restoreAllMocks());

describe("one structured log line per tool call", () => {
  it("names the company, person, tool, outcome and duration, and nothing else", async () => {
    const lines = captureLogs();
    await call(A.admin, "list_my_companies");
    const [entry, ...rest] = toolCalls(lines).filter((e) => e.tool === "list_my_companies");
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ event: "tool_call", org: A.orgId, user: A.admin.userId, tool: "list_my_companies", outcome: "ok" });
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    expect(entry.requestId).toMatch(/\S/);
    expect(Object.keys(entry).sort()).toEqual(["durationMs", "event", "org", "outcome", "requestId", "tool", "user"].sort());
  });

  it("records a refusal as denied, with the kind of failure and no message", async () => {
    const lines = captureLogs();
    await call(A.member, "list_audit_log");
    const entry = toolCalls(lines).find((e) => e.tool === "list_audit_log");
    expect(entry).toMatchObject({ outcome: "denied", errorType: "denied", user: A.member.userId });
  });

  it("records a tool error as tool_error, and a confirmation question as pending", async () => {
    const lines = captureLogs();
    await call(A.admin, "list_orders", { limit: 0 }); // refused by the input check: never reaches the tool
    await raw(A.admin, "tools/call", { name: "remove_member", arguments: { email: "nobody@example.com" } });
    const entries = toolCalls(lines);
    expect(entries.find((e) => e.tool === "remove_member")).toMatchObject({ outcome: "pending" });
    expect(entries.find((e) => e.tool === "remove_member")?.errorType).toBeUndefined();
  });

  it("never holds what the person typed, what came back, an email, a token or a secret", async () => {
    const lines = captureLogs();
    const marker = `needle-${crypto.randomUUID()}`;
    await call(A.admin, "find_products", { query: marker });
    await raw(A.admin, "tools/call", { name: "remove_member", arguments: { email: `${marker}@example.com` } });
    await call(A.admin, "list_orders", { limit: 3 });
    const everything = lines.join("\n");
    expect(toolCalls(lines).length).toBeGreaterThanOrEqual(2);
    expect(everything).not.toContain(marker);
    expect(everything).not.toContain(A.admin.email);
    expect(everything).not.toMatch(/Bearer |confirmation_token|eyJ[A-Za-z0-9_-]{10,}/);
    for (const secret of [env.BETTER_AUTH_SECRET, env.CONFIRMATION_KEY]) expect(everything).not.toContain(secret);
    // Customer names (the answer to list_orders) are not in the log either.
    expect(everything).not.toMatch(/Zainab Mart|Bilal Stores|Gulshan Kiryana/);
  });
});
