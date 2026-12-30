import { env } from "cloudflare:workers";
import { tenantObjectName } from "../tenant";
import { toolError } from "../tool-errors";
import type { UserState } from "./user-state";

// The signed-in person's UserState object. The name comes ONLY from the company and
// user in the verified identity (tenantObjectName): no tool takes a name, a company
// or a user as input, so nobody can reach another person's draft or counter.
export function userState(caller: { orgId: string; userId: string }): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(caller)));
}

// The limit is 20 write calls per person per minute. WRITE_LIMIT_PER_MINUTE exists only so the test
// suite (which makes hundreds of write calls as a handful of users) can raise it; it is not set in production.
function writeLimit(): number {
  const raw = (env as { WRITE_LIMIT_PER_MINUTE?: string }).WRITE_LIMIT_PER_MINUTE;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 20;
}

// Called first by every tool that changes data. Returns null when the call may go
// ahead, or the tool error to return when the person has used up their writes for now.
export async function checkWriteLimit(caller: { orgId: string; userId: string }) {
  const result = await userState(caller).consume(writeLimit());
  if (result.ok) return null;
  return toolError(
    `Rate limit reached: at most 20 write calls per minute for each person, and this one was not run. Nothing was changed. Do not retry yet: wait ${result.retryAfterSeconds} seconds, then try again. Retrying sooner will fail again.`,
  );
}

// Reads are limited too, more generously: 120 calls per person per minute. A read costs a
// database round trip and can be repeated by a loop or an injected instruction, so an
// unlimited read tool is a way to run up the bill or to crawl a company's data. READ_LIMIT_PER_MINUTE
// exists only so the test suite can raise it.
function readLimit(): number {
  const raw = (env as { READ_LIMIT_PER_MINUTE?: string }).READ_LIMIT_PER_MINUTE;
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 120;
}

export async function checkReadLimit(caller: { orgId: string; userId: string }) {
  const result = await userState(caller).consume(readLimit(), undefined, "reads");
  if (result.ok) return null;
  return toolError(
    `Rate limit reached: at most 120 read calls per minute for each person, and this one was not run. Do not retry yet: wait ${result.retryAfterSeconds} seconds, then try again. Retrying sooner will fail again.`,
  );
}
