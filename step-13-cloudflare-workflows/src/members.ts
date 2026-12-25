import { env } from "cloudflare:workers";
import { roleOf, type Role } from "./identity";

// Everything about who belongs to which company, in Better Auth's tables in D1
// (the "member" table says who belongs to which company and with what role, the
// "user" table holds names and emails, the "invitation" table holds open invitations).
//
// D1 has no row-level security, so the company is the guard here. Two rules keep
// that reviewable (test/architecture.test.ts):
//   1. this is the only file besides the sign-in code that touches these tables;
//   2. the company always comes from the verified identity and is a bound value
//      or an adapter condition, never put into query text, and never from input.
//
// The changing functions (invite, remove) write through Better Auth's own database
// adapter, not through the organization plugin's endpoints: those expect a
// signed-in browser session, and the connector's OAuth token is not one. So each
// one checks for itself that the caller is an admin of the company it acts on.

// The caller as the tools know them: the verified identity (or any object with
// these fields).
export interface Tenant {
  orgId: string;
  userId: string;
  role: Role;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: Role;
  // When they joined, as an ISO 8601 string.
  joinedAt: string;
}

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string | number;
}

// D1 gives back whatever Better Auth stored: an ISO string, or a number of
// milliseconds. Either way the caller gets an ISO string.
function toIso(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

// `tenant` is the verified identity of the caller (or any object with its orgId):
// the only company this function can read is the caller's own.
export async function listMembers(
  tenant: { orgId: string },
  limit: number,
  offset: number,
): Promise<{ members: CompanyMember[]; total: number }> {
  const { orgId } = tenant;
  const [page, count] = await env.DB.batch([
    env.DB.prepare(
      `select u.id as userId, u.name as name, u.email as email, m.role as role, m.createdAt as joinedAt
         from member m join "user" u on u.id = m.userId
        where m.organizationId = ?1
        order by m.createdAt, u.id
        limit ?2 offset ?3`,
    ).bind(orgId, limit, offset),
    env.DB.prepare("select count(*) as total from member where organizationId = ?1").bind(orgId),
  ]);

  const members = ((page?.results ?? []) as unknown as MemberRow[]).flatMap((row) => {
    const role = roleOf(row.role);
    // A row with a role we do not know is left out rather than guessed at.
    return role
      ? [{ userId: row.userId, name: row.name, email: row.email, role, joinedAt: toIso(row.joinedAt) }]
      : [];
  });
  const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  return { members, total };
}

// The person's role in the company RIGHT NOW, or undefined if they are not a member.
// Background work (the import queue consumer) calls this just before it writes, so a
// person removed or demoted after they started the work is noticed. Both ids come from
// the message's tenant envelope; the query binds both, so it reads one membership.
export async function currentRole(orgId: string, userId: string): Promise<Role | undefined> {
  const row = await env.DB.prepare("select role from member where organizationId = ?1 and userId = ?2")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? roleOf(row.role) : undefined;
}

// ---------------------------------------------------------------------------
// The companies the caller belongs to. This is the one read that spans
// companies, and it is bound to the caller's own user id: it lists the caller's
// memberships and nobody else's.

export interface MyCompany {
  id: string;
  name: string;
  role: Role;
}

export async function listMyCompanies(who: { userId: string }): Promise<MyCompany[]> {
  const { results } = await env.DB.prepare(
    `select o.id as id, o.name as name, m.role as role
       from member m join organization o on o.id = m.organizationId
      where m.userId = ?1
      order by o.name, o.id`,
  )
    .bind(who.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.flatMap((row) => {
    const role = roleOf(row.role);
    return role ? [{ id: row.id, name: row.name, role }] : [];
  });
}

// ---------------------------------------------------------------------------
// Changing who is in the company.

// Why a change was refused, in words the model can pass on.
export type Refusal = { ok: false; kind: "forbidden" | "invalid" | "conflict" | "not_found"; message: string };
const refuse = (kind: Refusal["kind"], message: string): Refusal => ({ ok: false, kind, message });

const FORBIDDEN_MESSAGE = "only company admins can do this. Ask an admin of your company.";
export const INVITATION_DAYS = 7;
export const MAX_PENDING_INVITATIONS = 50;

// Better Auth is large, so it is loaded the first time a membership change needs
// it, not when the Worker starts (the same reason src/index.ts imports it lazily).
async function adapter() {
  const { createAuthFromEnv } = await import("./auth");
  return (await createAuthFromEnv(env).$context).adapter;
}

const dateOf = (value: unknown): Date => (value instanceof Date ? value : new Date(value as string | number));

export interface Invitation {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: string;
  // True when an open invitation for this address already existed and was reused.
  reused: boolean;
}

interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: unknown;
  createdAt?: unknown;
  inviterId: string;
}

// Invites an email address to the caller's company. The server sends no email: the
// admin passes the invitation on, and the person accepts on a signed-in page of this
// server (see acceptInvitation). The invitation is for the CALLER'S company only.
export async function inviteMember(
  tenant: Tenant,
  input: { email: string; role: Role },
): Promise<({ ok: true } & Invitation) | Refusal> {
  if (tenant.role !== "admin") return refuse("forbidden", FORBIDDEN_MESSAGE);
  const email = input.email.trim().toLowerCase();
  const db = await adapter();

  // Already in the company?
  const user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
  if (user) {
    const membership = await db.findOne({
      model: "member",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (membership) return refuse("conflict", `${email} is already a member of this company.`);
  }

  // The same address twice gives the same open invitation, not a second one.
  const now = new Date();
  const open = (
    await db.findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: tenant.orgId },
        { field: "status", value: "pending" },
      ],
    })
  ).filter((row) => dateOf(row.expiresAt) > now);
  const existing = open.find((row) => row.email.toLowerCase() === email);
  if (existing) {
    return {
      ok: true,
      invitationId: existing.id,
      email,
      role: roleOf(existing.role ?? "member") ?? "member",
      expiresAt: dateOf(existing.expiresAt).toISOString(),
      reused: true,
    };
  }
  if (open.length >= MAX_PENDING_INVITATIONS) {
    return refuse("conflict", `this company already has ${MAX_PENDING_INVITATIONS} open invitations. Wait for some to be accepted or to expire.`);
  }

  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  // The id Better Auth generates (about 190 random bits) is the secret the admin
  // hands over: whoever holds it and signs in with the invited address can accept.
  // The adapter makes its own id and ignores one passed in, so use the one it returns.
  const created = await db.create<InvitationRow>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email,
      role: input.role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: tenant.userId,
    },
  });
  return { ok: true, invitationId: created.id, email, role: input.role, expiresAt: expiresAt.toISOString(), reused: false };
}

// Removes a person, found by email, from the caller's company, and ends everything
// they could still use there. Their NEXT call is refused: /mcp re-reads membership
// on every request (src/mcp-auth.ts), and their saved approvals and refresh tokens
// for this company are deleted so the connector cannot get a new token either.
export async function removeMember(
  tenant: Tenant,
  input: { email: string },
): Promise<({ ok: true; email: string; role: Role }) | Refusal> {
  if (tenant.role !== "admin") return refuse("forbidden", FORBIDDEN_MESSAGE);
  const email = input.email.trim().toLowerCase();
  const db = await adapter();

  // Same answer whether the person is in another company or nowhere: this tool
  // must not tell an admin who else exists on the server.
  const notMember = refuse("not_found", `${email} is not a member of this company. Use list_company_members to see who is.`);
  const user = await db.findOne<{ id: string }>({ model: "user", where: [{ field: "email", value: email }] });
  if (!user) return notMember;
  const membership = await db.findOne<{ role: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: tenant.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (!membership) return notMember;
  const role = roleOf(membership.role) ?? "member";

  if (role === "admin") {
    const members = await db.findMany<{ role: string }>({
      model: "member",
      where: [{ field: "organizationId", value: tenant.orgId }],
    });
    if (members.filter((m) => roleOf(m.role) === "admin").length <= 1) {
      return refuse("conflict", "that person is the only admin, and a company must keep one. Make someone else an admin first.");
    }
  }

  const here = [
    { field: "organizationId", value: tenant.orgId },
    { field: "userId", value: user.id },
  ];
  await db.deleteMany({ model: "member", where: here });
  // Everything that would let their connector come back, for THIS company only.
  const theirs = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: tenant.orgId },
  ];
  for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
    await db.deleteMany({ model, where: theirs });
  }
  // Their browser sessions stop pointing at the company.
  await db.updateMany({
    model: "session",
    where: [
      { field: "userId", value: user.id },
      { field: "activeOrganizationId", value: tenant.orgId },
    ],
    update: { activeOrganizationId: null },
  });
  return { ok: true, email, role };
}

// ---------------------------------------------------------------------------
// Accepting an invitation. This is not a tool: it is the signed-in page at
// /accept-invitation (src/pages.ts), because it is the invitee who acts, and
// they are not yet in the company a tool could act for.
//
// THE LIMIT, written down in TENANCY.md: this server sends no email, so it cannot
// prove that the person owns the invited address. Acceptance therefore needs BOTH
// the invitation id (a random secret the admin passes on) and a signed-in user
// whose email, read from the server's own user record and never from the page,
// equals the invited address. Email delivery plus verification would be needed to
// close the gap.

export type Acceptance =
  | { ok: true; companyId: string; companyName: string; role: Role; alreadyMember: boolean }
  | { ok: false };

// One answer for every reason (unknown id, wrong person, expired, used): the page
// must not tell a stranger which part was wrong.
const NOT_VALID: Acceptance = { ok: false };

async function validInvitationFor(db: Awaited<ReturnType<typeof adapter>>, user: { email: string }, invitationId: string) {
  const invitation = await db.findOne<InvitationRow>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
  if (!invitation || invitation.status !== "pending" || dateOf(invitation.expiresAt) <= new Date()) return null;
  if (invitation.email.toLowerCase() !== user.email.trim().toLowerCase()) return null;
  return invitation;
}

// What the page may show, and only to the person the invitation is for.
export async function previewInvitation(
  user: { email: string },
  invitationId: string,
): Promise<{ companyName: string; role: Role } | null> {
  const db = await adapter();
  const invitation = await validInvitationFor(db, user, invitationId);
  if (!invitation) return null;
  const company = await db.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
  return company ? { companyName: company.name, role: roleOf(invitation.role ?? "member") ?? "member" } : null;
}

export async function acceptInvitation(user: { id: string; email: string }, invitationId: string): Promise<Acceptance> {
  const db = await adapter();
  const invitation = await validInvitationFor(db, user, invitationId);
  if (!invitation) return NOT_VALID;
  const company = await db.findOne<{ id: string; name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
  if (!company) return NOT_VALID;

  // Claim it first, so two clicks (or two tabs) cannot both create a membership.
  const claimed = await db.updateMany({
    model: "invitation",
    where: [
      { field: "id", value: invitation.id },
      { field: "status", value: "pending" },
    ],
    update: { status: "accepted" },
  });
  if (!claimed) return NOT_VALID;

  const role = roleOf(invitation.role ?? "member") ?? "member";
  const existing = await db.findOne({
    model: "member",
    where: [
      { field: "organizationId", value: company.id },
      { field: "userId", value: user.id },
    ],
  });
  if (existing) return { ok: true, companyId: company.id, companyName: company.name, role, alreadyMember: true };
  try {
    await db.create({
      model: "member",
      data: { id: crypto.randomUUID(), organizationId: company.id, userId: user.id, role, createdAt: new Date() },
    });
  } catch (error) {
    // Give the invitation back so the person can try again.
    await db.updateMany({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: "pending" } });
    throw error;
  }
  return { ok: true, companyId: company.id, companyName: company.name, role, alreadyMember: false };
}
