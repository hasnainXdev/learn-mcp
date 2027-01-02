import { env } from "cloudflare:workers";
import { roleOf, type Role } from "./identity";

// Everything about who belongs to which company, in Better Auth's tables in D1
// (the "member" table says who belongs to which company and with what role, the
// "user" table holds names and emails, the "invitation" table holds open invitations).
//
// Better Auth stores "admin" and "member"; the product calls them "manager" and
// "staff" (src/identity.ts). storedRole() translates back when writing.
// D1 has no row-level security, so the company is the guard here: the company
// always comes from the verified identity and is bound as a parameter.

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
  joinedAt: string;
}

interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string | number;
}

export const storedRole = (role: Role): "admin" | "member" => (role === "manager" ? "admin" : "member");

function toIso(value: string | number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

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
    return role
      ? [{ userId: row.userId, name: row.name, email: row.email, role, joinedAt: toIso(row.joinedAt) }]
      : [];
  });
  const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  return { members, total };
}

export async function currentRole(orgId: string, userId: string): Promise<Role | undefined> {
  const row = await env.DB.prepare("select role from member where organizationId = ?1 and userId = ?2")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row ? roleOf(row.role) : undefined;
}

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

export type Refusal = { ok: false; kind: "forbidden" | "invalid" | "conflict" | "not_found"; message: string };
const refuse = (kind: Refusal["kind"], message: string): Refusal => ({ ok: false, kind, message });

const FORBIDDEN_MESSAGE = "only company managers can do this. Ask a manager of your company.";
export const INVITATION_DAYS = 7;
export const MAX_PENDING_INVITATIONS = 50;

async function adapter() {
  const { createAuthFromEnv } = await import("./auth");
  return (await createAuthFromEnv(env as unknown as Env).$context).adapter;
}

const dateOf = (value: unknown): Date => (value instanceof Date ? value : new Date(value as string | number));

export interface Invitation {
  invitationId: string;
  email: string;
  role: Role;
  expiresAt: string;
  reused: boolean;
}

interface InvitationRow {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: unknown;
  inviterId: string;
}

export async function inviteMember(
  tenant: Tenant,
  input: { email: string; role: Role },
): Promise<({ ok: true } & Invitation) | Refusal> {
  if (tenant.role !== "manager") return refuse("forbidden", FORBIDDEN_MESSAGE);
  const email = input.email.trim().toLowerCase();
  const db = await adapter();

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
      role: roleOf(existing.role ?? "member") ?? "staff",
      expiresAt: dateOf(existing.expiresAt).toISOString(),
      reused: true,
    };
  }
  if (open.length >= MAX_PENDING_INVITATIONS) {
    return refuse("conflict", `this company already has ${MAX_PENDING_INVITATIONS} open invitations. Wait for some to be accepted or to expire.`);
  }

  const expiresAt = new Date(now.getTime() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const created = await db.create<InvitationRow>({
    model: "invitation",
    data: {
      organizationId: tenant.orgId,
      email,
      role: storedRole(input.role),
      status: "pending",
      expiresAt,
      inviterId: tenant.userId,
    },
  });
  return { ok: true, invitationId: created.id, email, role: input.role, expiresAt: expiresAt.toISOString(), reused: false };
}

export async function removeMember(
  tenant: Tenant,
  input: { email: string },
): Promise<({ ok: true; email: string; role: Role }) | Refusal> {
  if (tenant.role !== "manager") return refuse("forbidden", FORBIDDEN_MESSAGE);
  const email = input.email.trim().toLowerCase();
  const db = await adapter();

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
  const role = roleOf(membership.role) ?? "staff";

  if (role === "manager") {
    const members = await db.findMany<{ role: string }>({
      model: "member",
      where: [{ field: "organizationId", value: tenant.orgId }],
    });
    if (members.filter((m) => roleOf(m.role) === "manager").length <= 1) {
      return refuse("conflict", "that person is the only manager, and a company must keep one. Make someone else a manager first.");
    }
  }

  const here = [
    { field: "organizationId", value: tenant.orgId },
    { field: "userId", value: user.id },
  ];
  await db.deleteMany({ model: "member", where: here });
  const theirs = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: tenant.orgId },
  ];
  for (const model of ["oauthRefreshToken", "oauthAccessToken", "oauthConsent"]) {
    await db.deleteMany({ model, where: theirs });
  }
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

export type Acceptance =
  | { ok: true; companyId: string; companyName: string; role: Role; alreadyMember: boolean }
  | { ok: false };

const NOT_VALID: Acceptance = { ok: false };

async function validInvitationFor(db: Awaited<ReturnType<typeof adapter>>, user: { email: string }, invitationId: string) {
  const invitation = await db.findOne<InvitationRow>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
  if (!invitation || invitation.status !== "pending" || dateOf(invitation.expiresAt) <= new Date()) return null;
  if (invitation.email.toLowerCase() !== user.email.trim().toLowerCase()) return null;
  return invitation;
}

export async function previewInvitation(
  user: { email: string },
  invitationId: string,
): Promise<{ companyName: string; role: Role } | null> {
  const db = await adapter();
  const invitation = await validInvitationFor(db, user, invitationId);
  if (!invitation) return null;
  const company = await db.findOne<{ name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
  return company ? { companyName: company.name, role: roleOf(invitation.role ?? "member") ?? "staff" } : null;
}

export async function acceptInvitation(user: { id: string; email: string }, invitationId: string): Promise<Acceptance> {
  const db = await adapter();
  const invitation = await validInvitationFor(db, user, invitationId);
  if (!invitation) return NOT_VALID;
  const company = await db.findOne<{ id: string; name: string }>({ model: "organization", where: [{ field: "id", value: invitation.organizationId }] });
  if (!company) return NOT_VALID;

  const claimed = await db.updateMany({
    model: "invitation",
    where: [
      { field: "id", value: invitation.id },
      { field: "status", value: "pending" },
    ],
    update: { status: "accepted" },
  });
  if (!claimed) return NOT_VALID;

  const role = roleOf(invitation.role ?? "member") ?? "staff";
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
      data: { id: crypto.randomUUID(), organizationId: company.id, userId: user.id, role: storedRole(role), createdAt: new Date() },
    });
  } catch (error) {
    await db.updateMany({ model: "invitation", where: [{ field: "id", value: invitation.id }], update: { status: "pending" } });
    throw error;
  }
  return { ok: true, companyId: company.id, companyName: company.name, role, alreadyMember: false };
}
