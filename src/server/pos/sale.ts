import { randomBytes } from "node:crypto";
import { parseMoney } from "@/lib/money";
import { adjustmentFingerprint, applyAdjustments, cashChange, TILL_METHODS, type PriceChange, type TillMethod } from "@/lib/till";
import { normalizeGhanaPhone } from "@/lib/wholesale-credit";
import { PricingError, type BasketLine } from "@/lib/wholesale-pricing";
import { isUuid } from "@/lib/utils";
import { withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { publicRef } from "@/server/checkout/service";
import { sellOrderLines, StockShortError } from "@/server/inventory/service";
import { quoteBasket } from "@/server/wholesale/pricing";
import { ApprovalError, consumeApproval } from "@/server/pos/approvals";
import { requireOpenShift, ShiftError } from "@/server/pos/shifts";

export class TillError extends Error {}

export type TillSaleInput = {
  lines: BasketLine[];
  method: string;
  amountTendered?: number | null;
  reference?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  idempotencyKey: string;
  /** Total the cashier saw. The sale is refused if the server price differs. */
  expectedTotal: number;
  priceChanges?: PriceChange[];
  discount?: number;
  adjustReason?: string | null;
  /** A manager's approval for the price changes and discount, when the seller cannot approve them. */
  approvalId?: string | null;
};

export type TillSale = {
  orderId: string;
  publicRef: string;
  receiptToken: string;
  total: number;
  method: TillMethod;
  amountTendered: number | null;
  change: number;
  itemCount: number;
  duplicate: boolean;
};

function cleanLines(lines: BasketLine[]): BasketLine[] {
  if (!Array.isArray(lines) || lines.length === 0) throw new TillError("The basket is empty.");
  if (lines.length > 200) throw new TillError("Split this into smaller sales of up to 200 lines.");
  const merged = new Map<string, BasketLine>();
  for (const line of lines) {
    if (!line || !isUuid(String(line.productId)) || (line.variantId != null && !isUuid(String(line.variantId)))) {
      throw new TillError("Something in the basket is not a product. Clear it and add the items again.");
    }
    const key = `${line.productId}:${line.variantId ?? ""}`;
    const prior = merged.get(key);
    merged.set(key, {
      productId: line.productId,
      variantId: line.variantId ?? null,
      quantity: (prior?.quantity ?? 0) + Number(line.quantity),
    });
  }
  return [...merged.values()];
}

async function existingSale(db: Db, key: string): Promise<TillSale | null> {
  const found = await db.query<{
    id: string;
    public_ref: string;
    receipt_token: string | null;
    total: string;
    channel: string;
    method: string | null;
    amount_tendered: string | null;
    change_given: string | null;
    items: string;
  }>(sql`
    SELECT o.id, o.public_ref, o.receipt_token, o.total::text, o.channel,
           p.method, p.amount_tendered::text, p.change_given::text,
           (SELECT COALESCE(SUM(quantity), 0)::text FROM order_items WHERE order_id = o.id) AS items
      FROM orders o
      LEFT JOIN payments p ON p.order_id = o.id AND p.idempotency_key = ${`${key}:pay`}
     WHERE o.idempotency_key = ${key}
  `);
  const row = found.rows[0];
  if (!row) return null;
  if (row.channel !== "pos_retail") throw new TillError("Start a new sale and try again.");
  return {
    orderId: row.id,
    publicRef: row.public_ref,
    receiptToken: row.receipt_token ?? "",
    total: parseMoney(row.total),
    method: (row.method ?? "cash") as TillMethod,
    amountTendered: row.amount_tendered == null ? null : parseMoney(row.amount_tendered),
    change: row.change_given == null ? 0 : parseMoney(row.change_given),
    itemCount: Number(row.items),
    duplicate: true,
  };
}

/**
 * A walk-in sale at the till: priced on the server, stock taken off the shelf once, and the
 * payment recorded as taken by the cashier. Card and mobile money are not checked with a
 * provider here, so the cashier enters the approval or transaction ID they were shown.
 */
export async function createTillSale(
  input: TillSaleInput,
  actorUserId: string,
  options: { canApprove: boolean } = { canApprove: false },
): Promise<TillSale> {
  const key = String(input.idempotencyKey ?? "").trim();
  if (key.length < 8 || key.length > 100) throw new TillError("Start a new sale and try again.");
  if (!(TILL_METHODS as readonly string[]).includes(input.method)) throw new TillError("Pick how the customer paid.");
  const method = input.method as TillMethod;
  const lines = cleanLines(input.lines);
  const reference = input.reference?.trim().slice(0, 120) || null;
  if (method !== "cash" && (!reference || reference.length < 4)) {
    throw new TillError(
      method === "momo"
        ? "Enter the mobile money transaction ID from the shop phone."
        : "Enter the approval code from the card machine.",
    );
  }
  const customerName = input.customerName?.trim().slice(0, 120) || "Walk-in customer";
  const phoneText = input.customerPhone?.trim() ?? "";
  const customerPhone = phoneText ? normalizeGhanaPhone(phoneText) : "";
  if (customerPhone === null) throw new TillError("That phone number does not look right. Leave it empty if you are not sure.");

  try {
    return await withTransaction(async (db) => {
      const prior = await existingSale(db, key);
      if (prior) return prior;

      const shiftId = await requireOpenShift(db, actorUserId);
      const priced = await quoteBasket("retail", lines, db);
      let adjusted;
      try {
        adjusted = applyAdjustments(priced.lines, input.priceChanges ?? [], input.discount ?? 0);
      } catch (error) {
        throw new TillError((error as Error).message);
      }
      const total = adjusted.total;
      if (Math.round(total * 100) !== Math.round(Number(input.expectedTotal) * 100)) {
        throw new TillError(`Prices changed while you were selling. The total is now GH₵${total.toFixed(2)}. Check it with the customer.`);
      }

      let amountTendered: number | null = null;
      let change = 0;
      if (method === "cash") {
        const tendered = Number(input.amountTendered);
        const owed = cashChange(total, tendered);
        if (owed == null) throw new TillError("The cash taken is less than the total.");
        if (tendered > total + 10_000) throw new TillError("Check the cash amount. It is far more than the total.");
        amountTendered = parseMoney(tendered);
        change = owed;
      }

      const orderId = (await db.query<{ id: string }>(sql`SELECT gen_random_uuid() AS id`)).rows[0]!.id;
      let approvalId: string | null = null;
      const adjustReason = input.adjustReason?.trim().slice(0, 300) ?? "";
      if (adjusted.adjusted) {
        if (adjustReason.length < 3) throw new TillError("Say why the price was changed or the discount given.");
        if (!options.canApprove) {
          if (!input.approvalId) throw new ApprovalError("A manager has to approve price changes and discounts.");
          const approval = await consumeApproval(db, {
            approvalId: input.approvalId,
            kind: adjusted.priceChanges.length > 0 ? "price_override" : "discount",
            requestedBy: actorUserId,
            entityType: "order",
            entityId: orderId,
          });
          if (approval.metadata.fingerprint !== adjustmentFingerprint(adjusted.priceChanges, adjusted.discount)) {
            throw new ApprovalError("The prices or discount are not what the manager approved. Ask them again.");
          }
          approvalId = approval.id;
        }
      }
      const ref = publicRef();
      const receiptToken = randomBytes(18).toString("base64url");
      await db.query(sql`
        INSERT INTO orders (id, public_ref, full_name, phone, delivery_method, status, payment_status, subtotal,
                            discount_amount, shipping_amount, total, idempotency_key, channel, cashier_user_id,
                            shift_id, amount_paid, receipt_token)
        VALUES (${orderId}, ${ref}, ${customerName}, ${customerPhone}, 'collection', 'collected', 'paid', ${adjusted.subtotal},
                ${adjusted.discount}, 0, ${total}, ${key}, 'pos_retail', ${actorUserId}, ${shiftId}, ${total}, ${receiptToken})
      `);
      for (const line of adjusted.lines) {
        await db.query(sql`
          INSERT INTO order_items (order_id, product_id, variant_id, product_name, sku, unit_price, quantity, line_total,
                                   pricing_source, retail_unit_price, unit_cost, approval_id)
          VALUES (${orderId}, ${line.productId}, ${line.variantId}, ${line.name}, ${line.sku}, ${line.unitPrice},
                  ${line.quantity}, ${line.lineTotal}, ${line.overridden ? "override" : line.pricingSource},
                  ${line.retailUnitPrice}, ${line.unitCost}, ${line.overridden ? approvalId : null})
        `);
      }
      try {
        await sellOrderLines(db, { orderId, source: "pos_sale", actorUserId });
      } catch (error) {
        if (!(error instanceof StockShortError)) throw error;
        const nameFor = (sku: string) => priced.lines.find((line) => line.sku === sku)?.name ?? sku;
        throw new StockShortError(error.shortages.map((s) => ({ ...s, sku: nameFor(s.sku) })));
      }
      await db.query(sql`
        INSERT INTO payments (order_id, provider, provider_ref, amount, status, method, recorded_by, shift_id,
                              idempotency_key, amount_tendered, change_given, provider_verified)
        VALUES (${orderId}, 'pos', ${reference}, ${total}, 'successful', ${method}, ${actorUserId}, ${shiftId},
                ${`${key}:pay`}, ${amountTendered}, ${method === "cash" ? change : null}, FALSE)
      `);
      await db.query(sql`
        INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
        VALUES (${orderId}, NULL, 'collected', ${actorUserId}, 'Sold at the till')
      `);
      await writeAuditLog(
        {
          actorUserId,
          action: "pos.sale",
          entityType: "order",
          entityId: orderId,
          metadata: {
            total,
            method,
            lines: priced.lines.length,
            ...(adjusted.adjusted
              ? { discount: adjusted.discount, priceChanges: adjusted.priceChanges, reason: adjustReason, approvalId }
              : {}),
          },
        },
        db,
      );
      return {
        orderId,
        publicRef: ref,
        receiptToken,
        total,
        method,
        amountTendered,
        change,
        itemCount: priced.lines.reduce((sum, line) => sum + line.quantity, 0),
        duplicate: false,
      };
    });
  } catch (error) {
    if (error instanceof StockShortError) {
      const names = error.shortages
        .map((s) => (s.available > 0 ? `${s.sku} (only ${s.available} left)` : `${s.sku} (none left)`))
        .join(", ");
      throw new TillError(`Not enough stock: ${names}. Lower the quantity or remove it.`);
    }
    if (error instanceof PricingError || error instanceof ShiftError || error instanceof ApprovalError) {
      throw new TillError(error.message);
    }
    if ((error as { code?: string }).code === "23505") {
      const prior = await withTransaction((db) => existingSale(db, key));
      if (prior) return prior;
    }
    throw error;
  }
}
