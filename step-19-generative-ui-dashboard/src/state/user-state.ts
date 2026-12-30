import { DurableObject } from "cloudflare:workers";
import { applyChange, DRAFT_TTL_MS, type Draft, type DraftChange } from "./draft";

// One UserState object per signed-in person (named org:<orgId>:user:<userId> by
// tenantObjectName, from the verified token, never from tool input). It holds:
//   - the person's draft order, built over several tool calls;
//   - the timestamps of their recent write calls, for the rate limit.
//
// Why a Durable Object: every request for this name reaches this one object, which
// handles them one at a time, so two calls at the same moment cannot both read an old
// count or both edit an old draft. Workers KV could not promise that.
//
// The methods below are called from the Worker as ordinary async methods (RPC).

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;

export type LimitResult = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number };

export class UserState extends DurableObject<Env> {
  // --- the draft order ---

  async view(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  async change(change: DraftChange): Promise<{ ok: true; draft: Draft } | { ok: false; problem: string }> {
    const result = applyChange(await this.ctx.storage.get<Draft>("draft"), change, Date.now());
    if (!result.ok) return result;
    await this.ctx.storage.put("draft", result.draft);
    await this.scheduleCleanup();
    return result;
  }

  async clear(): Promise<boolean> {
    const had = (await this.ctx.storage.get("draft")) !== undefined;
    await this.ctx.storage.delete("draft");
    return had;
  }

  // submit_draft reads the draft, saves the order in Neon, and only then clears it.
  // finishSubmit clears the draft only if it is still the one that was saved: an edit
  // made in between has a new id and is kept.
  async finishSubmit(draftId: string): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft?.id === draftId) await this.ctx.storage.delete("draft");
  }

  // --- the rate limit ---

  // Counts one write call. A sliding window: at most WRITE_LIMIT calls in any WINDOW_MS.
  // Because the object takes calls in turn, simultaneous calls cannot all pass.
  //
  // `bucket` keeps two separate counts per person: "writes" (tools that change data) and
  // "reads" (tools that only look), so a burst of reads cannot use up the writes.
  async consume(limit = WRITE_LIMIT, windowMs = WINDOW_MS, bucket: "writes" | "reads" = "writes"): Promise<LimitResult> {
    const now = Date.now();
    const recent = ((await this.ctx.storage.get<number[]>(bucket)) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      await this.ctx.storage.put(bucket, recent);
      return { ok: false, retryAfterSeconds };
    }
    recent.push(now);
    await this.ctx.storage.put(bucket, recent);
    await this.scheduleCleanup();
    return { ok: true, remaining: limit - recent.length };
  }

  // --- clean-up ---

  // An alarm clears a draft nobody touched for a day. With no draft and no recent
  // writes the object sets no alarm, and with no requests it is evicted from memory
  // (its stored data stays): an idle object costs nothing.
  private async scheduleCleanup(): Promise<void> {
    const draft = await this.ctx.storage.get<Draft>("draft");
    const when = draft ? Date.parse(draft.expires_at) : Date.now() + WINDOW_MS;
    await this.ctx.storage.setAlarm(when);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.ctx.storage.get<Draft>("draft");
    if (draft && Date.parse(draft.expires_at) <= now) {
      await this.ctx.storage.delete("draft");
    }
    for (const bucket of ["writes", "reads"]) {
      const recent = ((await this.ctx.storage.get<number[]>(bucket)) ?? []).filter((t) => now - t < WINDOW_MS);
      if (recent.length > 0) await this.ctx.storage.put(bucket, recent);
      else await this.ctx.storage.delete(bucket);
    }
    const left = await this.ctx.storage.get<Draft>("draft");
    if (left) await this.ctx.storage.setAlarm(Math.max(Date.parse(left.expires_at), now + 1000));
  }

  // What is stored, for the dashboard and tests (never returned by a tool).
  async debugKeys(): Promise<string[]> {
    return [...(await this.ctx.storage.list()).keys()];
  }
}

export { DRAFT_TTL_MS };
