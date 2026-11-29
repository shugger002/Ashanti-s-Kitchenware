import { parseMoney } from "@/lib/money";
import { isUuid } from "@/lib/utils";
import { query, withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { ApprovalError, consumeApproval } from "@/server/pos/approvals";

export class ShiftError extends Error {}

export const CASH_MOVEMENT_KINDS = ["pay_in", "pay_out", "drop"] as const;
export type CashMovementKind = (typeof CASH_MOVEMENT_KINDS)[number];

export const CASH_MOVEMENT_LABEL: Record<CashMovementKind, string> = {
  pay_in: "Cash put in",
  pay_out: "Cash paid out",
  drop: "Taken to the safe",
};

export type OpenShift = { id: string; cashierUserId: string; openedAt: string; openingFloat: number };

export type ShiftSale = {
  orderId: string;
  publicRef: string;
  invoiceNumber: string | null;
  channel: string;
  status: string;
  total: number;
  createdAt: string;
  customer: string;
  methods: string[];
  voidable: boolean;
};

export type ShiftSummary = {
  id: string;
  status: "open" | "closed";
  cashierUserId: string;
  cashierName: string;
  openedAt: string;
  closedAt: string | null;
  closedByName: string | null;
  openingFloat: number;
  takings: { method: string; amount: number; count: number }[];
  salesCount: number;
  salesTotal: number;
  voidCount: number;
  voidTotal: number;
  onAccount: number;
  movements: { id: string; kind: CashMovementKind; amount: number; reason: string; actorName: string; createdAt: string; approved: boolean }[];
  expectedCash: number;
  countedCash: number | null;
  variance: number | null;
  notes: string | null;
};

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function toAmount(value: unknown, label: string, { allowZero = false } = {}): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || (!allowZero && amount === 0)) throw new ShiftError(`Enter the ${label}.`);
  if (amount > 10_000_000) throw new ShiftError(`Check the ${label}. It looks too large.`);
  return money(amount);
}

export async function getOpenShift(userId: string): Promise<OpenShift | null> {
  const found = await query<{ id: string; cashier_user_id: string; opened_at: Date; opening_float: string }>(sql`
    SELECT id, cashier_user_id, opened_at, opening_float::text FROM shifts WHERE cashier_user_id = ${userId} AND status = 'open'
  `);
  const row = found.rows[0];
  return row
    ? { id: row.id, cashierUserId: row.cashier_user_id, openedAt: row.opened_at.toISOString(), openingFloat: parseMoney(row.opening_float) }
    : null;
}

/** Till sales need an open shift so every cedi taken is counted when the till closes. */
export async function requireOpenShift(db: Db, userId: string): Promise<string> {
  const found = await db.query<{ id: string }>(sql`
    SELECT id FROM shifts WHERE cashier_user_id = ${userId} AND status = 'open' FOR SHARE
  `);
  const id = found.rows[0]?.id;
  if (!id) throw new ShiftError("Open the till first. Count the float in the drawer and start a shift.");
  return id;
}

export async function openShift(userId: string, openingFloat: number): Promise<OpenShift> {
  const float = toAmount(openingFloat, "float in the drawer", { allowZero: true });
  try {
    return await withTransaction(async (db) => {
      const inserted = await db.query<{ id: string; opened_at: Date }>(sql`
        INSERT INTO shifts (cashier_user_id, opening_float) VALUES (${userId}, ${float}) RETURNING id, opened_at
      `);
      const row = inserted.rows[0]!;
      await writeAuditLog(
        { actorUserId: userId, action: "shift.open", entityType: "shift", entityId: row.id, metadata: { openingFloat: float } },
        db,
      );
      return { id: row.id, cashierUserId: userId, openedAt: row.opened_at.toISOString(), openingFloat: float };
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      const open = await getOpenShift(userId);
      if (open) return open;
    }
    throw error;
  }
}

async function expectedCash(db: Db, shiftId: string, openingFloat: number): Promise<number> {
  const result = await db.query<{ cash_in: string; moved: string }>(sql`
    SELECT
      (SELECT COALESCE(sum(amount), 0) FROM payments
        WHERE shift_id = ${shiftId} AND method = 'cash' AND status = 'successful')::text AS cash_in,
      (SELECT COALESCE(sum(CASE WHEN kind = 'pay_in' THEN amount ELSE -amount END), 0) FROM cash_movements
        WHERE shift_id = ${shiftId})::text AS moved
  `);
  const row = result.rows[0]!;
  return money(openingFloat + parseMoney(row.cash_in) + parseMoney(row.moved));
}

export async function getShiftSummary(shiftId: string): Promise<ShiftSummary | null> {
  if (!isUuid(shiftId)) return null;
  const found = await query<{
    id: string;
    status: "open" | "closed";
    cashier_user_id: string;
    cashier_name: string;
    opened_at: Date;
    closed_at: Date | null;
    closed_by_name: string | null;
    opening_float: string;
    expected_cash: string | null;
    counted_cash: string | null;
    variance: string | null;
    notes: string | null;
  }>(sql`
    SELECT s.id, s.status, s.cashier_user_id, u.full_name AS cashier_name, s.opened_at, s.closed_at,
           c.full_name AS closed_by_name, s.opening_float::text, s.expected_cash::text, s.counted_cash::text,
           s.variance::text, s.notes
      FROM shifts s
      JOIN users u ON u.id = s.cashier_user_id
      LEFT JOIN users c ON c.id = s.closed_by
     WHERE s.id = ${shiftId}
  `);
  const shift = found.rows[0];
  if (!shift) return null;

  const [takings, sales, movements] = await Promise.all([
    query<{ method: string; amount: string; count: string }>(sql`
      SELECT COALESCE(method, 'other') AS method, sum(amount)::text AS amount, count(*)::text AS count
        FROM payments
       WHERE shift_id = ${shiftId} AND status = 'successful'
       GROUP BY 1
       ORDER BY sum(amount) DESC
    `),
    query<{ sales: string; total: string; voids: string; void_total: string; on_account: string }>(sql`
      SELECT count(*) FILTER (WHERE status NOT IN ('cancelled', 'refunded'))::text AS sales,
             COALESCE(sum(total) FILTER (WHERE status NOT IN ('cancelled', 'refunded')), 0)::text AS total,
             count(*) FILTER (WHERE status = 'cancelled')::text AS voids,
             COALESCE(sum(total) FILTER (WHERE status = 'cancelled'), 0)::text AS void_total,
             COALESCE(sum(GREATEST(0, total - returned_value - amount_paid)) FILTER (WHERE status NOT IN ('cancelled', 'refunded') AND channel = 'pos_wholesale'), 0)::text AS on_account
        FROM orders
       WHERE shift_id = ${shiftId}
    `),
    query<{ id: string; kind: CashMovementKind; amount: string; reason: string; actor_name: string; created_at: Date; approval_id: string | null }>(sql`
      SELECT m.id, m.kind, m.amount::text, m.reason, u.full_name AS actor_name, m.created_at, m.approval_id
        FROM cash_movements m
        JOIN users u ON u.id = m.actor_user_id
       WHERE m.shift_id = ${shiftId}
       ORDER BY m.created_at
    `),
  ]);
  const openingFloat = parseMoney(shift.opening_float);
  const salesRow = sales.rows[0]!;
  const expected =
    shift.expected_cash != null
      ? parseMoney(shift.expected_cash)
      : await withTransaction((db) => expectedCash(db, shiftId, openingFloat));
  return {
    id: shift.id,
    status: shift.status,
    cashierUserId: shift.cashier_user_id,
    cashierName: shift.cashier_name,
    openedAt: shift.opened_at.toISOString(),
    closedAt: shift.closed_at ? shift.closed_at.toISOString() : null,
    closedByName: shift.closed_by_name,
    openingFloat,
    takings: takings.rows.map((row) => ({ method: row.method, amount: parseMoney(row.amount), count: Number(row.count) })),
    salesCount: Number(salesRow.sales),
    salesTotal: parseMoney(salesRow.total),
    voidCount: Number(salesRow.voids),
    voidTotal: parseMoney(salesRow.void_total),
    onAccount: parseMoney(salesRow.on_account),
    movements: movements.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      amount: parseMoney(row.amount),
      reason: row.reason,
      actorName: row.actor_name,
      createdAt: row.created_at.toISOString(),
      approved: row.approval_id != null,
    })),
    expectedCash: expected,
    countedCash: shift.counted_cash == null ? null : parseMoney(shift.counted_cash),
    variance: shift.variance == null ? null : parseMoney(shift.variance),
    notes: shift.notes,
  };
}

export async function listShiftSales(shiftId: string): Promise<ShiftSale[]> {
  if (!isUuid(shiftId)) return [];
  const result = await query<{
    id: string;
    public_ref: string;
    invoice_number: string | null;
    channel: string;
    status: string;
    total: string;
    created_at: Date;
    customer: string;
    methods: string[] | null;
    shift_open: boolean;
  }>(sql`
    SELECT o.id, o.public_ref, o.invoice_number, o.channel, o.status, o.total::text, o.created_at,
           COALESCE(wc.business_name, o.full_name) AS customer,
           (SELECT array_agg(DISTINCT p.method) FROM payments p WHERE p.order_id = o.id AND p.method IS NOT NULL) AS methods,
           s.status = 'open' AS shift_open
      FROM orders o
      JOIN shifts s ON s.id = o.shift_id
      LEFT JOIN wholesale_customers wc ON wc.id = o.wholesale_customer_id
     WHERE o.shift_id = ${shiftId}
     ORDER BY o.created_at DESC
  `);
  return result.rows.map((row) => ({
    orderId: row.id,
    publicRef: row.public_ref,
    invoiceNumber: row.invoice_number,
    channel: row.channel,
    status: row.status,
    total: parseMoney(row.total),
    createdAt: row.created_at.toISOString(),
    customer: row.customer,
    methods: row.methods ?? [],
    voidable: row.shift_open && row.channel === "pos_retail" && row.status === "collected",
  }));
}

export async function listShifts(filter: { status?: "open" | "closed" | "all"; limit?: number } = {}) {
  const status = filter.status ?? "all";
  const result = await query<{
    id: string;
    status: "open" | "closed";
    cashier_name: string;
    opened_at: Date;
    closed_at: Date | null;
    opening_float: string;
    expected_cash: string | null;
    counted_cash: string | null;
    variance: string | null;
    sales: string;
    total: string;
  }>(sql`
    SELECT s.id, s.status, u.full_name AS cashier_name, s.opened_at, s.closed_at, s.opening_float::text,
           s.expected_cash::text, s.counted_cash::text, s.variance::text,
           (SELECT count(*) FROM orders o WHERE o.shift_id = s.id AND o.status NOT IN ('cancelled', 'refunded'))::text AS sales,
           (SELECT COALESCE(sum(o.total), 0) FROM orders o WHERE o.shift_id = s.id AND o.status NOT IN ('cancelled', 'refunded'))::text AS total
      FROM shifts s
      JOIN users u ON u.id = s.cashier_user_id
     WHERE ${status === "all" ? sql`TRUE` : sql`s.status = ${status}`}
     ORDER BY s.status = 'open' DESC, s.opened_at DESC
     LIMIT ${Math.min(Math.max(filter.limit ?? 60, 1), 200)}
  `);
  return result.rows.map((row) => ({
    id: row.id,
    status: row.status,
    cashierName: row.cashier_name,
    openedAt: row.opened_at.toISOString(),
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    openingFloat: parseMoney(row.opening_float),
    expectedCash: row.expected_cash == null ? null : parseMoney(row.expected_cash),
    countedCash: row.counted_cash == null ? null : parseMoney(row.counted_cash),
    variance: row.variance == null ? null : parseMoney(row.variance),
    salesCount: Number(row.sales),
    salesTotal: parseMoney(row.total),
  }));
}

async function payOutOfShift(
  db: Db,
  input: { shiftId: string; openingFloat: number; actorUserId: string; amount: number; reason: string },
) {
  const available = await expectedCash(db, input.shiftId, input.openingFloat);
  if (input.amount > available) throw new ShiftError(`There should only be ${available.toFixed(2)} in the drawer.`);
  const inserted = await db.query<{ id: string }>(sql`
    INSERT INTO cash_movements (shift_id, kind, amount, reason, actor_user_id)
    VALUES (${input.shiftId}, 'pay_out', ${input.amount}, ${input.reason}, ${input.actorUserId})
    RETURNING id
  `);
  await writeAuditLog(
    {
      actorUserId: input.actorUserId,
      action: "shift.pay_out",
      entityType: "shift",
      entityId: input.shiftId,
      metadata: { amount: input.amount, reason: input.reason, refund: true },
    },
    db,
  );
  return { shiftId: input.shiftId, movementId: inserted.rows[0]!.id };
}

function cleanPayOut(amount: number, reason: string) {
  const cash = money(amount);
  if (!(cash > 0)) throw new ShiftError("Enter the amount of cash going back.");
  const why = String(reason ?? "").trim().slice(0, 300);
  if (why.length < 3) throw new ShiftError("Say what the cash is for.");
  return { cash, why };
}

/**
 * Cash handed back for a refund, taken from the actor's open till.
 * The caller is already inside a transaction. A return approval covers this, so it does not ask again.
 */
export async function payOutFromOpenShift(
  db: Db,
  input: { actorUserId: string; amount: number; reason: string },
): Promise<{ shiftId: string; movementId: string }> {
  const { cash, why } = cleanPayOut(input.amount, input.reason);
  const found = await db.query<{ id: string; opening_float: string }>(sql`
    SELECT id, opening_float::text FROM shifts
     WHERE cashier_user_id = ${input.actorUserId} AND status = 'open'
     FOR UPDATE
  `);
  const shift = found.rows[0];
  if (!shift) throw new ShiftError("Open the till before handing cash back.");
  return payOutOfShift(db, {
    shiftId: shift.id,
    openingFloat: parseMoney(shift.opening_float),
    actorUserId: input.actorUserId,
    amount: cash,
    reason: why,
  });
}

/**
 * Cash handed back for a return. If the sale's own till is still open, the cash leaves that drawer.
 * Otherwise it leaves the till that is open now.
 */
export async function payCashRefund(
  db: Db,
  input: { orderId: string; actorUserId: string; amount: number; reason: string },
): Promise<{ shiftId: string; movementId: string }> {
  const { cash, why } = cleanPayOut(input.amount, input.reason);
  const saleShift = await db.query<{ id: string; opening_float: string }>(sql`
    SELECT s.id, s.opening_float::text
      FROM payments p
      JOIN shifts s ON s.id = p.shift_id
     WHERE p.order_id = ${input.orderId} AND p.method = 'cash' AND p.status = 'successful' AND s.status = 'open'
     ORDER BY p.created_at DESC
     LIMIT 1
     FOR UPDATE OF s
  `);
  const shift = saleShift.rows[0];
  if (!shift) return payOutFromOpenShift(db, { actorUserId: input.actorUserId, amount: cash, reason: why });
  return payOutOfShift(db, {
    shiftId: shift.id,
    openingFloat: parseMoney(shift.opening_float),
    actorUserId: input.actorUserId,
    amount: cash,
    reason: why,
  });
}

/** Pay-outs take cash out of the drawer, so a cashier needs a manager's approval for them. */
export async function recordCashMovement(input: {
  shiftId: string;
  kind: string;
  amount: number;
  reason: string;
  actorUserId: string;
  canApprove: boolean;
  approvalId?: string | null;
}): Promise<string> {
  if (!(CASH_MOVEMENT_KINDS as readonly string[]).includes(input.kind)) throw new ShiftError("Pick what the cash is for.");
  const kind = input.kind as CashMovementKind;
  const amount = toAmount(input.amount, "amount");
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  if (reason.length < 3) throw new ShiftError("Say what the cash is for.");
  return withTransaction(async (db) => {
    const shift = await db.query<{ status: string; cashier_user_id: string }>(sql`
      SELECT status, cashier_user_id FROM shifts WHERE id = ${input.shiftId} FOR UPDATE
    `);
    const row = shift.rows[0];
    if (!row || row.status !== "open") throw new ShiftError("That shift is already closed.");
    if (row.cashier_user_id !== input.actorUserId && !input.canApprove) throw new ShiftError("That is someone else's till.");
    const movementId = (await db.query<{ id: string }>(sql`SELECT gen_random_uuid() AS id`)).rows[0]!.id;
    let approvalId: string | null = null;
    if (kind === "pay_out" && !input.canApprove) {
      if (!input.approvalId) throw new ApprovalError("A manager has to approve cash paid out.");
      const approval = await consumeApproval(db, {
        approvalId: input.approvalId,
        kind: "cash_out",
        requestedBy: input.actorUserId,
        entityType: "cash_movement",
        entityId: movementId,
      });
      if (money(Number(approval.metadata.amount)) !== amount) {
        throw new ApprovalError("The amount is not what the manager approved. Ask them again.");
      }
      approvalId = approval.id;
    }
    if (kind !== "pay_in") {
      const available = await expectedCash(db, input.shiftId, parseMoney(
        (await db.query<{ f: string }>(sql`SELECT opening_float::text AS f FROM shifts WHERE id = ${input.shiftId}`)).rows[0]!.f,
      ));
      if (amount > available) throw new ShiftError(`There should only be ${available.toFixed(2)} in the drawer.`);
    }
    await db.query(sql`
      INSERT INTO cash_movements (id, shift_id, kind, amount, reason, actor_user_id, approval_id)
      VALUES (${movementId}, ${input.shiftId}, ${kind}, ${amount}, ${reason}, ${input.actorUserId}, ${approvalId})
    `);
    await writeAuditLog(
      {
        actorUserId: input.actorUserId,
        action: `shift.${kind}`,
        entityType: "shift",
        entityId: input.shiftId,
        metadata: { amount, reason, approvalId },
      },
      db,
    );
    return movementId;
  });
}

/**
 * The cashier counts the drawer before seeing what the system expects. The difference is kept
 * with the shift, and a note is required whenever the count is off.
 */
export async function closeShift(input: {
  shiftId: string;
  countedCash: number;
  notes?: string | null;
  actorUserId: string;
  canManage: boolean;
}): Promise<{ expectedCash: number; countedCash: number; variance: number }> {
  const counted = toAmount(input.countedCash, "cash you counted", { allowZero: true });
  const notes = input.notes?.trim().slice(0, 500) || null;
  return withTransaction(async (db) => {
    const found = await db.query<{ status: string; cashier_user_id: string; opening_float: string }>(sql`
      SELECT status, cashier_user_id, opening_float::text FROM shifts WHERE id = ${input.shiftId} FOR UPDATE
    `);
    const shift = found.rows[0];
    if (!shift) throw new ShiftError("That shift was not found.");
    if (shift.status !== "open") throw new ShiftError("That shift is already closed.");
    if (shift.cashier_user_id !== input.actorUserId && !input.canManage) throw new ShiftError("Only a manager can close someone else's till.");
    const expected = await expectedCash(db, input.shiftId, parseMoney(shift.opening_float));
    const variance = money(counted - expected);
    if (variance !== 0 && (!notes || notes.length < 3)) {
      throw new ShiftError("The count does not match. Count again, or add a note saying what happened.");
    }
    await db.query(sql`
      UPDATE shifts
         SET status = 'closed', closed_at = now(), closed_by = ${input.actorUserId},
             expected_cash = ${expected}, counted_cash = ${counted}, variance = ${variance}, notes = ${notes}
       WHERE id = ${input.shiftId}
    `);
    await writeAuditLog(
      {
        actorUserId: input.actorUserId,
        action: "shift.close",
        entityType: "shift",
        entityId: input.shiftId,
        metadata: { expected, counted, variance },
      },
      db,
    );
    return { expectedCash: expected, countedCash: counted, variance };
  });
}
