import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import wranglerText from "../wrangler.jsonc?raw";
import { parseJsonc } from "../scripts/tenant-databases";

// Step 18: staging and production are separate. Wrangler does not inherit bindings into an
// environment, so each is written out twice, and nothing here may let a copy-and-paste slip point
// staging at a production resource (staging must never read or write real customers' data).

interface Env {
  name?: string;
  vars?: { BETTER_AUTH_URL?: string };
  hyperdrive?: { binding: string; id: string }[];
  kv_namespaces?: { binding: string; id: string }[];
  d1_databases?: { binding: string; database_name: string; database_id: string }[];
  durable_objects?: { bindings: { name: string; class_name: string }[] };
  queues?: { producers: { binding: string; queue: string }[]; consumers: { queue: string; dead_letter_queue?: string }[] };
  workflows?: { name: string; binding: string; class_name: string }[];
  ai?: { binding: string };
  observability?: { enabled?: boolean; traces?: { enabled?: boolean }; logs?: { enabled?: boolean } };
  env?: { staging?: Env };
}
const production = parseJsonc(wranglerText) as Env;
const staging = production.env?.staging as Env;

// Every name or id that identifies a resource, so two environments can be checked for overlap.
function resources(e: Env): string[] {
  return [
    ...(e.hyperdrive ?? []).map((h) => `hyperdrive:${h.id}`),
    ...(e.kv_namespaces ?? []).map((k) => `kv:${k.id}`),
    ...(e.d1_databases ?? []).flatMap((d) => [`d1-id:${d.database_id}`, `d1-name:${d.database_name}`]),
    ...(e.queues?.producers ?? []).map((q) => `queue:${q.queue}`),
    ...(e.queues?.consumers ?? []).flatMap((q) => [`queue:${q.queue}`, ...(q.dead_letter_queue ? [`queue:${q.dead_letter_queue}`] : [])]),
    ...(e.workflows ?? []).map((w) => `workflow:${w.name}`),
    ...(e.vars?.BETTER_AUTH_URL ? [`url:${e.vars.BETTER_AUTH_URL}`] : []),
  ];
}
const bindingNames = (e: Env) => [
  ...(e.hyperdrive ?? []).map((h) => `hyperdrive:${h.binding}`),
  ...(e.kv_namespaces ?? []).map((k) => `kv:${k.binding}`),
  ...(e.d1_databases ?? []).map((d) => `d1:${d.binding}`),
  ...(e.durable_objects?.bindings ?? []).map((b) => `do:${b.name}:${b.class_name}`),
  ...(e.queues?.producers ?? []).map((q) => `queue:${q.binding}`),
  ...(e.workflows ?? []).map((w) => `workflow:${w.binding}:${w.class_name}`),
  ...(e.ai ? [`ai:${e.ai.binding}`] : []),
];

describe("staging and production environments", () => {
  it("has a staging environment with its own Worker name", () => {
    expect(staging).toBeDefined();
    expect(production.name).toBe("learn-mcp-step-18");
    // Wrangler names the staging Worker <name>-staging.
    expect(staging.vars?.BETTER_AUTH_URL).toContain("learn-mcp-step-18-staging.");
    expect(production.vars?.BETTER_AUTH_URL).not.toContain("-staging");
  });

  it("shares no resource with production: not a database, namespace, queue, Workflow, Hyperdrive config or address", () => {
    const shared = resources(staging).filter((r) => resources(production).includes(r));
    expect(shared).toEqual([]);
    expect(resources(staging).length).toBeGreaterThanOrEqual(10);
  });

  it("binds every kind of resource production binds, under the same names, so the same code runs in both", () => {
    expect(bindingNames(staging).sort()).toEqual(bindingNames(production).sort());
    for (const key of ["enabled"] as const) {
      expect(staging.observability?.[key]).toBe(true);
      expect(staging.observability?.traces?.enabled).toBe(true);
      expect(staging.observability?.logs?.enabled).toBe(true);
    }
  });

  it("gives staging a dead-letter queue and a consumer for every queue it sends to", () => {
    const produced = (staging.queues?.producers ?? []).map((p) => p.queue);
    const consumed = (staging.queues?.consumers ?? []).map((c) => c.queue);
    for (const queue of produced) expect(consumed).toContain(queue);
    for (const c of staging.queues?.consumers ?? []) if (c.dead_letter_queue) expect(consumed).toContain(c.dead_letter_queue);
  });

  it("keeps secrets out of the config: no key, token or connection string", () => {
    // (Comments may name the secrets; the settings themselves may not hold one.)
    const settings = JSON.stringify(production);
    expect(settings).not.toMatch(/postgres(ql)?:\/\//i);
    expect(settings).not.toMatch(/BETTER_AUTH_SECRET|CONFIRMATION_KEY|sk-ant-|Bearer /);
  });
});

describe("GET /health", () => {
  it("answers without a token, says only that it is up, and is not cached", async () => {
    const response = await exports.default.fetch("https://example.com/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("is read-only: only GET answers it", async () => {
    const post = await exports.default.fetch("https://example.com/health", { method: "POST", body: "{}" });
    expect(post.status).not.toBe(200);
  });
});
