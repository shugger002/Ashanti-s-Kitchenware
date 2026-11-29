import { parseMoney } from "@/lib/money";
import { isUuid } from "@/lib/utils";
import { withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { restockPaidOrder } from "@/server/inventory/service";
import { ApprovalError, consumeApproval } from "@/server/pos/approvals";

export class VoidError extends Error {}

/**
 * Cancels a walk-in till sale while its shift is still open: the stock goes back on the shelf,
 * the payment is marked reversed so the drawer stops expecting it, and the order is cancelled.
 * After the shift closes, use a return instead.
 */
export async function voidTillSale(input: {
  orderId: string;
  reason: string;
  actorUserId: string;
  canApprove: boolean;
  approvalId?: string | null;
}): Promise<{ total: number }> {
  if (!isUuid(input.orderId)) throw new VoidError("That sale was not found.");
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  if (reason.length < 3) throw new VoidError("Say why the sale is being voided.");
  return withTransaction(async (db) => {
    const found = await db.query<{
      channel: string;
      status: string;
      total: string;
      shift_status: string | null;
      shift_cashier: string | null;
    }>(sql`
      SELECT o.channel, o.status, o.total::text, s.status AS shift_status, s.cashier_user_id AS shift_cashier
        FROM orders o
        LEFT JOIN shifts s ON s.id = o.shift_id
       WHERE o.id = ${input.orderId}
       FOR UPDATE OF o
    `);
    const order = found.rows[0];
    if (!order) throw new VoidError("That sale was not found.");
    if (order.channel !== "pos_retail") throw new VoidError("Only walk-in till sales can be voided.");
    if (order.status === "cancelled") throw new VoidError("That sale was already voided.");
    if (order.status !== "collected") throw new VoidError("That sale cannot be voided now.");
    if (order.shift_status !== "open") throw new VoidError("That shift is closed. Use a return instead.");
    if (order.shift_cashier !== input.actorUserId && !input.canApprove) {
      throw new VoidError("Only a manager can void a sale from someone else's till.");
    }

    let approvalId: string | null = null;
    if (!input.canApprove) {
      if (!input.approvalId) throw new ApprovalError("A manager has to approve a void.");
      const approval = await consumeApproval(db, {
        approvalId: input.approvalId,
        kind: "void",
        requestedBy: input.actorUserId,
        entityType: "order",
        entityId: input.orderId,
      });
      if (approval.metadata.orderId !== input.orderId) throw new ApprovalError("That approval was for a different sale.");
      approvalId = approval.id;
    }

    await restockPaidOrder(db, { orderId: input.orderId, reason: "Till sale voided", actorUserId: input.actorUserId });
    await db.query(sql`
      UPDATE payments SET status = 'reversed', updated_at = now()
       WHERE order_id = ${input.orderId} AND status = 'successful'
    `);
    await db.query(sql`
      UPDATE orders SET status = 'cancelled', payment_status = 'refunded', amount_paid = 0, updated_at = now()
       WHERE id = ${input.orderId}
    `);
    await db.query(sql`
      INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
      VALUES (${input.orderId}, 'collected', 'cancelled', ${input.actorUserId}, ${`Voided at the till: ${reason}`})
    `);
    const total = parseMoney(order.total);
    await writeAuditLog(
      {
        actorUserId: input.actorUserId,
        action: "pos.void",
        entityType: "order",
        entityId: input.orderId,
        metadata: { total, reason, approvalId },
      },
      db,
    );
    return { total };
  });
}
