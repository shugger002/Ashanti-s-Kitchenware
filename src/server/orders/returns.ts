import { parseMoney } from "@/lib/money";
import { ReturnMoneyError, settleReturn } from "@/lib/return-money";
import { isUuid } from "@/lib/utils";
import { paymentStatusFor } from "@/lib/wholesale-credit";
import { query, withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { moveStock } from "@/server/inventory/service";
import { ApprovalError, consumeApproval } from "@/server/pos/approvals";
import { payCashRefund } from "@/server/pos/shifts";

export const REFUND_METHODS = ["cash", "momo", "card", "bank_transfer", "store_credit", "none"] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

const SHELF_SOURCES = ["sale", "pos_sale", "wholesale_sale", "restock", "return"];

export class ReturnError extends Error {}

export type ReturnLineInput = {
  orderItemId: string;
  quantity: number;
  condition: "restock" | "damaged";
};

export type ReturnResult = {
  returnId: string;
  goodsValue: number;
  /** Money given back by cash, mobile money, card or bank. */
  cashRefund: number;
  /** Value put on a wholesale account, or cleared because the whole invoice was returned. */
  credit: number;
  duplicate: boolean;
};

export type ReturnableLine = {
  orderItemId: string;
  name: string;
  sku: string;
  quantity: number;
  returned: number;
  remaining: number;
};

export type OrderReturnRow = {
  id: string;
  reason: string;
  refundAmount: number;
  refundMethod: string | null;
  createdAt: string;
  lines: { name: string; quantity: number; condition: string }[];
};

function cents(value: number) {
  return Math.round(value * 100);
}

function lineValueCents(lineCents: number, quantity: number, already: number, take: number) {
  const used = Math.round((lineCents * already) / quantity);
  if (already + take === quantity) return lineCents - used;
  return Math.round((lineCents * take) / quantity);
}

type ItemRow = {
  id: string;
  product_name: string;
  sku: string;
  quantity: number;
  line_total: string;
  product_id: string | null;
  variant_id: string | null;
  returned: string;
};

async function loadItems(db: Db, orderId: string) {
  return db.query<ItemRow>(sql`
    SELECT oi.id, oi.product_name, oi.sku, oi.quantity, oi.line_total::text, oi.product_id, oi.variant_id,
           COALESCE(SUM(ri.quantity), 0)::text AS returned
      FROM order_items oi
      LEFT JOIN return_items ri ON ri.order_item_id = oi.id
     WHERE oi.order_id = ${orderId}
     GROUP BY oi.id
     ORDER BY oi.product_name
  `);
}

function cleanLines(lines: ReturnLineInput[]) {
  if (!Array.isArray(lines) || lines.length === 0) throw new ReturnError("Say what is coming back.");
  const merged = new Map<string, ReturnLineInput>();
  for (const line of lines) {
    if (!line || !isUuid(String(line.orderItemId))) throw new ReturnError("That line is not on this order.");
    const quantity = Math.floor(Number(line.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    if (line.condition !== "restock" && line.condition !== "damaged") {
      throw new ReturnError("Say whether each item goes back on the shelf or is damaged.");
    }
    const prev = merged.get(line.orderItemId);
    if (prev && prev.condition !== line.condition) {
      throw new ReturnError("A line can come back as good or damaged, not both at once.");
    }
    merged.set(line.orderItemId, { orderItemId: line.orderItemId, quantity: (prev?.quantity ?? 0) + quantity, condition: line.condition });
  }
  if (merged.size === 0) throw new ReturnError("Say what is coming back.");
  return [...merged.values()];
}

/**
 * Takes goods back from a sale. Good items go on the shelf. Damaged items stay off it.
 * Money still owed is reduced first. Anything beyond that is given back by the method chosen.
 * Cash comes out of the open till. Stock is never taken a second time.
 */
export async function createReturn(input: {
  orderId: string;
  lines: ReturnLineInput[];
  reason: string;
  refundMethod: string;
  idempotencyKey: string;
  actorUserId: string;
  /** Owner or manager. Anyone else needs a refund approval for the same amounts. */
  canRefund: boolean;
  approvalId?: string | null;
}): Promise<ReturnResult> {
  if (!isUuid(input.orderId)) throw new ReturnError("That order was not found.");
  const key = String(input.idempotencyKey ?? "").trim();
  if (key.length < 8 || key.length > 100) throw new ReturnError("Start this return again.");
  const reason = String(input.reason ?? "").trim().slice(0, 500);
  if (reason.length < 3) throw new ReturnError("Say why the goods are coming back.");
  if (!(REFUND_METHODS as readonly string[]).includes(input.refundMethod)) {
    throw new ReturnError("Choose how any money goes back.");
  }
  const refundMethod = input.refundMethod as RefundMethod;
  const lines = cleanLines(input.lines);

  try {
    return await withTransaction(async (db) => {
      const prior = await db.query<{ id: string; order_id: string; refund_amount: string; goods_value: string }>(sql`
        SELECT id, order_id, refund_amount::text, goods_value::text FROM returns WHERE idempotency_key = ${key}
      `);
      const existing = prior.rows[0];
      if (existing) {
        if (existing.order_id !== input.orderId) throw new ReturnError("Start this return again.");
        return {
          returnId: existing.id,
          goodsValue: parseMoney(existing.goods_value),
          cashRefund: parseMoney(existing.refund_amount),
          credit: 0,
          duplicate: true,
        };
      }

      const locked = await db.query<{
        status: string;
        channel: string;
        payment_status: string;
        total: string;
        amount_paid: string;
        returned_value: string;
        wholesale_customer_id: string | null;
      }>(sql`
        SELECT status, channel, payment_status, total::text, amount_paid::text, returned_value::text, wholesale_customer_id
          FROM orders WHERE id = ${input.orderId} FOR UPDATE
      `);
      const order = locked.rows[0];
      if (!order) throw new ReturnError("That order was not found.");
      if (order.status === "pending_payment") throw new ReturnError("This order is not paid for yet, so there is nothing to return.");
      if (order.status === "cancelled" || order.status === "refunded") {
        throw new ReturnError("This order is already closed. There is nothing left to return.");
      }
      if (refundMethod === "store_credit" && order.channel !== "pos_wholesale") {
        throw new ReturnError("Account credit is only for wholesale customers.");
      }

      const items = await loadItems(db, input.orderId);
      const byId = new Map(items.rows.map((row) => [row.id, row]));
      const planned: {
        orderItemId: string;
        quantity: number;
        condition: "restock" | "damaged";
        value: number;
        productId: string | null;
        variantId: string | null;
        sku: string;
      }[] = [];
      let goodsCents = 0;
      for (const line of lines) {
        const item = byId.get(line.orderItemId);
        if (!item) throw new ReturnError("That line is not on this order.");
        const already = Number(item.returned);
        if (line.quantity > item.quantity - already) {
          throw new ReturnError(`${item.product_name} only has ${item.quantity - already} left to return.`);
        }
        const value = lineValueCents(cents(parseMoney(item.line_total)), item.quantity, already, line.quantity);
        goodsCents += value;
        planned.push({
          orderItemId: line.orderItemId,
          quantity: line.quantity,
          condition: line.condition,
          value: value / 100,
          productId: item.product_id,
          variantId: item.variant_id,
          sku: item.sku,
        });
      }
      const goodsValue = goodsCents / 100;
      if (!(goodsValue > 0)) throw new ReturnError("Say what is coming back.");
      const fullyReturned = items.rows.every((item) => {
        const take = planned.find((line) => line.orderItemId === item.id)?.quantity ?? 0;
        return Number(item.returned) + take === item.quantity;
      });
      let settled;
      try {
        settled = settleReturn({
          total: parseMoney(order.total),
          amountPaid: parseMoney(order.amount_paid),
          returnedValue: parseMoney(order.returned_value),
          goodsValue,
          refundMethod,
        });
      } catch (error) {
        if (error instanceof ReturnMoneyError) throw new ReturnError(error.message);
        throw error;
      }
      const { cashRefund, looseCredit, credit } = settled;

      if ((cashRefund > 0 || credit > 0) && !input.canRefund) {
        if (!input.approvalId) throw new ApprovalError("A manager has to approve this return.");
        const approval = await consumeApproval(db, {
          approvalId: input.approvalId,
          kind: "refund",
          requestedBy: input.actorUserId,
          entityType: "return",
          entityId: key,
        });
        if (approval.metadata.orderId !== input.orderId) throw new ApprovalError("That approval was for a different order.");
        if (Number(approval.metadata.refundCents) !== cents(cashRefund) || Number(approval.metadata.creditCents) !== cents(credit)) {
          throw new ApprovalError("The amounts are not what the manager approved. Ask them again.");
        }
      }

      const stock = await db.query<{ order_item_id: string; inventory_id: string | null }>(sql`
        SELECT oi.id AS order_item_id, i.id AS inventory_id
          FROM order_items oi
          LEFT JOIN inventory i
            ON (oi.variant_id IS NOT NULL AND i.variant_id = oi.variant_id)
            OR (oi.variant_id IS NULL AND i.product_id = oi.product_id AND i.variant_id IS NULL)
         WHERE oi.order_id = ${input.orderId}
      `);
      const inventoryOf = new Map(stock.rows.map((row) => [row.order_item_id, row.inventory_id]));
      const qtyByInventory = new Map<string, number>();
      for (const line of planned) {
        const inventoryId = inventoryOf.get(line.orderItemId);
        if (!inventoryId) throw new ReturnError(`No stock record for ${line.sku}.`);
        qtyByInventory.set(inventoryId, (qtyByInventory.get(inventoryId) ?? 0) + line.quantity);
      }
      const inventoryIds = [...qtyByInventory.keys()].sort();
      await db.query(sql`SELECT id FROM inventory WHERE id = ANY(${inventoryIds}::uuid[]) ORDER BY id FOR UPDATE`);
      const ledger = await db.query<{ inventory_id: string; sold: string }>(sql`
        SELECT inventory_id,
               COALESCE(-sum(delta_on_hand) FILTER (WHERE source = ANY(${SHELF_SOURCES}::text[])), 0)::text AS sold
          FROM inventory_movements
         WHERE order_id = ${input.orderId}
         GROUP BY inventory_id
      `);
      const soldOf = new Map(ledger.rows.map((row) => [row.inventory_id, Number(row.sold)]));
      for (const [inventoryId, quantity] of qtyByInventory) {
        if (quantity > (soldOf.get(inventoryId) ?? 0)) {
          throw new ReturnError("Those goods are already back on the shelf.");
        }
      }
      for (const line of planned) {
        const inventoryId = inventoryOf.get(line.orderItemId)!;
        await moveStock(db, {
          inventoryId,
          deltaOnHand: line.quantity,
          reason: "Customer return",
          source: "return",
          orderId: input.orderId,
          actorUserId: input.actorUserId,
        });
        if (line.condition === "damaged") {
          await moveStock(db, {
            inventoryId,
            deltaOnHand: -line.quantity,
            reason: "Returned damaged",
            source: "damaged",
            orderId: input.orderId,
            actorUserId: input.actorUserId,
          });
        }
      }

      const inserted = await db.query<{ id: string }>(sql`
        INSERT INTO returns (order_id, processed_by, approval_id, goods_value, refund_amount, refund_method, reason, idempotency_key)
        VALUES (${input.orderId}, ${input.actorUserId}, ${input.canRefund ? null : input.approvalId ?? null},
                ${goodsValue}, ${cashRefund}, ${cashRefund > 0 || credit > 0 ? refundMethod : "none"}, ${reason}, ${key})
        RETURNING id
      `);
      const returnId = inserted.rows[0]!.id;
      for (const line of planned) {
        await db.query(sql`
          INSERT INTO return_items (return_id, order_item_id, inventory_id, quantity, condition)
          VALUES (${returnId}, ${line.orderItemId}, ${inventoryOf.get(line.orderItemId)!}, ${line.quantity}, ${line.condition})
        `);
      }

      let shiftId: string | null = null;
      if (cashRefund > 0 && refundMethod === "cash") {
        const paidOut = await payCashRefund(db, {
          orderId: input.orderId,
          actorUserId: input.actorUserId,
          amount: cashRefund,
          reason: `Return: ${reason}`.slice(0, 300),
        });
        shiftId = paidOut.shiftId;
        await db.query(sql`UPDATE returns SET shift_id = ${shiftId} WHERE id = ${returnId}`);
      }
      if (looseCredit > 0 && order.wholesale_customer_id) {
        await db.query(sql`
          INSERT INTO payments (order_id, wholesale_customer_id, provider, amount, status, method, recorded_by,
                                idempotency_key, note, provider_verified)
          VALUES (${input.orderId}, ${order.wholesale_customer_id}, 'return', ${looseCredit}, 'successful', 'manual',
                  ${input.actorUserId}, ${`${key}:credit`}, ${`Return credit. ${reason}`.slice(0, 300)}, FALSE)
        `);
      }

      const nextReturned = parseMoney(parseMoney(order.returned_value) + goodsValue);
      const nextPaid = parseMoney(Math.max(0, parseMoney(order.amount_paid) - cashRefund - looseCredit));
      const note = `Returned: ${reason}`;
      if (fullyReturned) {
        await db.query(sql`
          UPDATE orders
             SET status = 'refunded', payment_status = 'refunded',
                 returned_value = ${nextReturned}, amount_paid = ${nextPaid}, updated_at = now()
           WHERE id = ${input.orderId}
        `);
        await db.query(sql`
          INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
          VALUES (${input.orderId}, ${order.status}, 'refunded', ${input.actorUserId}, ${note})
        `);
      } else {
        const nextStatus = ["paid", "partially_paid", "unpaid"].includes(order.payment_status)
          ? paymentStatusFor(parseMoney(order.total), nextPaid, nextReturned)
          : order.payment_status;
        await db.query(sql`
          UPDATE orders
             SET returned_value = ${nextReturned}, amount_paid = ${nextPaid}, payment_status = ${nextStatus}, updated_at = now()
           WHERE id = ${input.orderId}
        `);
        await db.query(sql`
          INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
          VALUES (${input.orderId}, ${order.status}, ${order.status}, ${input.actorUserId}, ${note})
        `);
      }

      await writeAuditLog(
        {
          actorUserId: input.actorUserId,
          action: "order.return",
          entityType: "order",
          entityId: input.orderId,
          metadata: { returnId, goodsValue, cashRefund, credit, refundMethod, fullyReturned },
        },
        db,
      );
      return { returnId, goodsValue, cashRefund, credit, duplicate: false };
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      const prior = await query<{ id: string; order_id: string; refund_amount: string; goods_value: string }>(sql`
        SELECT id, order_id, refund_amount::text, goods_value::text FROM returns WHERE idempotency_key = ${key}
      `);
      const existing = prior.rows[0];
      if (existing && existing.order_id === input.orderId) {
        return {
          returnId: existing.id,
          goodsValue: parseMoney(existing.goods_value),
          cashRefund: parseMoney(existing.refund_amount),
          credit: 0,
          duplicate: true,
        };
      }
    }
    throw error;
  }
}

/** What a return would do, so a manager can approve the same amounts. */
export async function quoteReturn(orderId: string, lines: ReturnLineInput[], refundMethod: string): Promise<{
  goodsValue: number;
  cashRefund: number;
  credit: number;
}> {
  if (!isUuid(orderId)) throw new ReturnError("That order was not found.");
  if (!(REFUND_METHODS as readonly string[]).includes(refundMethod)) throw new ReturnError("Choose how any money goes back.");
  const cleaned = cleanLines(lines);
  const order = await query<{
    status: string;
    channel: string;
    total: string;
    amount_paid: string;
    returned_value: string;
  }>(sql`
    SELECT status, channel, total::text, amount_paid::text, returned_value::text FROM orders WHERE id = ${orderId}
  `);
  const row = order.rows[0];
  if (!row) throw new ReturnError("That order was not found.");
  if (row.status === "cancelled" || row.status === "refunded" || row.status === "pending_payment") {
    throw new ReturnError("This order cannot take a return.");
  }
  if (refundMethod === "store_credit" && row.channel !== "pos_wholesale") {
    throw new ReturnError("Account credit is only for wholesale customers.");
  }
  const items = await loadItems({ query } as Db, orderId);
  let goodsCents = 0;
  for (const line of cleaned) {
    const item = items.rows.find((candidate) => candidate.id === line.orderItemId);
    if (!item) throw new ReturnError("That line is not on this order.");
    const already = Number(item.returned);
    if (line.quantity > item.quantity - already) throw new ReturnError(`${item.product_name} only has ${item.quantity - already} left to return.`);
    goodsCents += lineValueCents(cents(parseMoney(item.line_total)), item.quantity, already, line.quantity);
  }
  const goodsValue = goodsCents / 100;
  try {
    const settled = settleReturn({
      total: parseMoney(row.total),
      amountPaid: parseMoney(row.amount_paid),
      returnedValue: parseMoney(row.returned_value),
      goodsValue,
      refundMethod,
    });
    return { goodsValue, cashRefund: settled.cashRefund, credit: settled.credit };
  } catch (error) {
    if (error instanceof ReturnMoneyError) throw new ReturnError(error.message);
    throw error;
  }
}

export async function listReturnableLines(orderId: string): Promise<ReturnableLine[]> {
  if (!isUuid(orderId)) return [];
  const items = await loadItems({ query } as Db, orderId);
  return items.rows.map((row) => {
    const returned = Number(row.returned);
    return {
      orderItemId: row.id,
      name: row.product_name,
      sku: row.sku,
      quantity: row.quantity,
      returned,
      remaining: row.quantity - returned,
    };
  });
}

export async function listOrderReturns(orderId: string): Promise<OrderReturnRow[]> {
  if (!isUuid(orderId)) return [];
  const result = await query<{
    id: string;
    reason: string;
    refund_amount: string;
    refund_method: string | null;
    created_at: Date;
    lines: { name: string; quantity: number; condition: string }[] | string;
  }>(sql`
    SELECT r.id, r.reason, r.refund_amount::text, r.refund_method, r.created_at,
           COALESCE(json_agg(json_build_object('name', oi.product_name, 'quantity', ri.quantity, 'condition', ri.condition)
                             ORDER BY oi.product_name), '[]'::json) AS lines
      FROM returns r
      JOIN return_items ri ON ri.return_id = r.id
      JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE r.order_id = ${orderId}
     GROUP BY r.id
     ORDER BY r.created_at
  `);
  return result.rows.map((row) => ({
    id: row.id,
    reason: row.reason,
    refundAmount: parseMoney(row.refund_amount),
    refundMethod: row.refund_method,
    createdAt: row.created_at.toISOString(),
    lines: typeof row.lines === "string" ? JSON.parse(row.lines) : row.lines,
  }));
}
