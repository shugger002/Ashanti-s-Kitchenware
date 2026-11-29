import { withTransaction, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { cancelUnpaidOrderTx } from "@/server/checkout/service";
import { syncMoolreOrder, syncOpenMoolreOrders } from "@/server/payments/moolre-sync";

export const UNPAID_HOLD_MINUTES = 120;
export const EXPIRED_NOTE = "Unpaid for 2 hours. Stock released.";

/** Desk refresh: ask Moolre about open orders, then free stock held by expired ones. */
export async function refreshOpenOrders(): Promise<void> {
  await syncOpenMoolreOrders();
  try {
    await releaseExpiredOrders();
  } catch (error) {
    console.error("expired order release skipped", error);
  }
}

/** Cancels online orders still unpaid after the hold window and frees their stock. Returns how many were released. */
export async function releaseExpiredOrders(limit = 25): Promise<number> {
  const stale = await query<{ id: string; has_moolre: boolean }>(sql`
    SELECT o.id,
           EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.provider = 'moolre') AS has_moolre
      FROM orders o
     WHERE o.status = 'pending_payment'
       AND o.payment_status <> 'paid'
       AND o.created_at < now() - make_interval(mins => ${UNPAID_HOLD_MINUTES})
     ORDER BY o.created_at
     LIMIT ${limit}
  `);

  let released = 0;
  for (const order of stale.rows) {
    if (order.has_moolre) {
      const state = await syncMoolreOrder(order.id);
      if (state === "paid" || state === "unreachable" || state === "mismatch") continue;
    }
    const cancelled = await withTransaction(async (db) => {
      const locked = await db.query<{ status: string; payment_status: string }>(sql`
        SELECT status, payment_status FROM orders WHERE id = ${order.id} FOR UPDATE SKIP LOCKED
      `);
      const row = locked.rows[0];
      if (!row || row.status !== "pending_payment" || row.payment_status === "paid") return false;
      await cancelUnpaidOrderTx(db, {
        orderId: order.id,
        fromStatus: row.status,
        actorUserId: null,
        note: EXPIRED_NOTE,
      });
      return true;
    });
    if (cancelled) released += 1;
  }
  return released;
}
