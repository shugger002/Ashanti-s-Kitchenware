import { query, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { verifyPassword } from "@/server/auth/password";
import { isLoginBlocked, recordAuthFailure } from "@/server/auth/rate-limit";
import { LOGIN_LOCK_MESSAGE, clearUserLoginLockout, isAccountLocked, registerUserLoginFailure } from "@/server/auth/lockout";
import { writeAuditLog } from "@/server/auth/audit";
import { hasPermission } from "@/server/auth/types";

export const APPROVAL_KINDS = ["price_override", "discount", "void", "cash_out", "refund"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/** How long a manager's approval can wait at the till before it has to be given again. */
export const APPROVAL_MINUTES = 15;

export class ApprovalError extends Error {}

export type ApprovalGrant = { approvalId: string; approverName: string };

function cleanReason(reason: string): string {
  const text = String(reason ?? "").trim().slice(0, 500);
  if (text.length < 3) throw new ApprovalError("Say why in a few words.");
  return text;
}

/**
 * A manager types their own email and password on the till. Wrong passwords count against
 * the same lockout as signing in, so the till cannot be used to guess a manager's password.
 */
export async function grantApproval(input: {
  kind: ApprovalKind;
  reason: string;
  requestedBy: string;
  email: string;
  password: string;
  ip: string | null;
  metadata: Record<string, unknown>;
}): Promise<ApprovalGrant> {
  if (!(APPROVAL_KINDS as readonly string[]).includes(input.kind)) throw new ApprovalError("That cannot be approved here.");
  const reason = cleanReason(input.reason);
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!email || !input.password) throw new ApprovalError("The manager needs to enter their email and password.");
  if (await isLoginBlocked(email, input.ip)) throw new ApprovalError(LOGIN_LOCK_MESSAGE);

  const found = await query<{
    id: string;
    full_name: string;
    password_hash: string;
    is_active: boolean;
    locked_until: Date | null;
    roles: string[];
  }>(sql`
    SELECT u.id, u.full_name, u.password_hash, u.is_active, u.locked_until,
           array_agg(ur.role_slug)::text[] AS roles
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
     WHERE lower(u.email) = ${email}
     GROUP BY u.id
  `);
  const approver = found.rows[0];
  if (approver && isAccountLocked(approver.locked_until)) throw new ApprovalError(LOGIN_LOCK_MESSAGE);
  if (!approver || !approver.is_active || !(await verifyPassword(approver.password_hash, input.password))) {
    await recordAuthFailure(email, input.ip);
    if (approver) await registerUserLoginFailure(approver.id);
    throw new ApprovalError("That email and password did not match a manager.");
  }
  await clearUserLoginLockout(approver.id);
  if (!hasPermission(approver.roles, "pos.approve")) {
    throw new ApprovalError("Only an owner or manager can approve this.");
  }
  if (approver.id === input.requestedBy) {
    throw new ApprovalError("Someone else has to approve this. You can make this change yourself without approval.");
  }

  const inserted = await query<{ id: string }>(sql`
    INSERT INTO approvals (kind, requested_by, approved_by, reason, metadata)
    VALUES (${input.kind}, ${input.requestedBy}, ${approver.id}, ${reason}, ${JSON.stringify(input.metadata)}::jsonb)
    RETURNING id
  `);
  const approvalId = inserted.rows[0]!.id;
  await writeAuditLog({
    actorUserId: approver.id,
    action: "pos.approval",
    entityType: "approval",
    entityId: approvalId,
    metadata: { kind: input.kind, requestedBy: input.requestedBy },
  });
  return { approvalId, approverName: approver.full_name.split(/\s+/)[0] ?? approver.full_name };
}

/**
 * Uses an approval once, for the person who asked for it. Returns the metadata the manager
 * approved so the caller can check the change matches what was agreed.
 */
export async function consumeApproval(
  db: Db,
  input: { approvalId: string; kind: ApprovalKind; requestedBy: string; entityType: string; entityId: string },
): Promise<{ id: string; approvedBy: string; reason: string; metadata: Record<string, unknown> }> {
  const found = await db.query<{
    id: string;
    approved_by: string;
    reason: string;
    metadata: Record<string, unknown>;
    entity_id: string | null;
    fresh: boolean;
  }>(sql`
    SELECT id, approved_by, reason, metadata, entity_id,
           created_at > now() - make_interval(mins => ${APPROVAL_MINUTES}) AS fresh
      FROM approvals
     WHERE id = ${input.approvalId} AND kind = ${input.kind} AND requested_by = ${input.requestedBy}
     FOR UPDATE
  `);
  const row = found.rows[0];
  if (!row) throw new ApprovalError("That approval was not found. Ask the manager again.");
  if (row.entity_id && row.entity_id !== input.entityId) throw new ApprovalError("That approval was already used. Ask the manager again.");
  if (!row.entity_id && !row.fresh) throw new ApprovalError("That approval has run out. Ask the manager again.");
  if (!row.entity_id) {
    await db.query(sql`
      UPDATE approvals SET entity_type = ${input.entityType}, entity_id = ${input.entityId} WHERE id = ${row.id}
    `);
  }
  return { id: row.id, approvedBy: row.approved_by, reason: row.reason, metadata: row.metadata ?? {} };
}
