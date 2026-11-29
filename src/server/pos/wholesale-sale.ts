import { randomBytes } from "node:crypto";
import { parseMoney } from "@/lib/money";
import { lineKey } from "@/lib/till";
import {
  creditProblemText,
  dueDateFrom,
  PAYMENT_METHODS,
  paymentStatusFor,
  type PaymentMethod,
} from "@/lib/wholesale-credit";
import { PricingError, type BasketLine } from "@/lib/wholesale-pricing";
import { isUuid } from "@/lib/utils";
import { withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { publicRef } from "@/server/checkout/service";
import { sellOrderLines, StockShortError } from "@/server/inventory/service";
import { quoteBasket } from "@/server/wholesale/pricing";
import { allocatePayment, applyUnappliedCredit, lockCustomerCredit } from "@/server/wholesale/customers";
import { TillError } from "@/server/pos/sale";
import { requireOpenShift, ShiftError } from "@/server/pos/shifts";
import {
  cleanFulfilment,
  type WholesaleDeliveryInput,
  type WholesaleFulfilment,
} from "@/lib/wholesale-fulfilment";

export type WholesaleSaleInput = {
  customerId: string;
  lines: BasketLine[];
  /** Money taken now. The rest goes on the customer's account. */
  paidNow: number;
  method?: string | null;
  amountTendered?: number | null;
  reference?: string | null;
  idempotencyKey: string;
  expectedTotal: number;
  /** Taken now leaves with the customer. Pickup and delivery go to the pack desk. Stock is taken once here. */
  fulfilment?: WholesaleFulfilment | null;
  pickupNote?: string | null;
  delivery?: WholesaleDeliveryInput | null;
};

export type WholesaleSale = {
  orderId: string;
  invoiceNumber: string;
  publicRef: string;
  receiptToken: string;
  customerId: string;
  businessName: string;
  total: number;
  savings: number;
  paidNow: number;
  onAccount: number;
  dueDate: string | null;
  method: PaymentMethod | null;
  change: number;
  itemCount: number;
  fulfilment: WholesaleFulfilment;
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
    const key = lineKey(line);
    merged.set(key, {
      productId: line.productId,
      variantId: line.variantId ?? null,
      quantity: (merged.get(key)?.quantity ?? 0) + Number(line.quantity),
    });
  }
  return [...merged.values()];
}

async function existingSale(db: Db, key: string): Promise<WholesaleSale | null> {
  const found = await db.query<{
    id: string;
    invoice_number: string | null;
    public_ref: string;
    receipt_token: string | null;
    wholesale_customer_id: string | null;
    business_name: string | null;
    channel: string;
    status: string;
    delivery_method: string;
    total: string;
    due_date: string | null;
    method: string | null;
    paid_now: string | null;
    change_given: string | null;
    items: string;
    savings: string;
  }>(sql`
    SELECT o.id, o.invoice_number, o.public_ref, o.receipt_token, o.wholesale_customer_id, c.business_name,
           o.channel, o.status, o.delivery_method, o.total::text, o.due_date::text,
           p.method, p.amount::text AS paid_now, p.change_given::text,
           (SELECT COALESCE(SUM(quantity), 0)::text FROM order_items WHERE order_id = o.id) AS items,
           (SELECT COALESCE(SUM(GREATEST(retail_unit_price - unit_price, 0) * quantity), 0)::text
              FROM order_items WHERE order_id = o.id) AS savings
      FROM orders o
      LEFT JOIN wholesale_customers c ON c.id = o.wholesale_customer_id
      LEFT JOIN payments p ON p.order_id = o.id AND p.idempotency_key = ${`${key}:pay`}
     WHERE o.idempotency_key = ${key}
  `);
  const row = found.rows[0];
  if (!row) return null;
  if (row.channel !== "pos_wholesale" || !row.wholesale_customer_id) throw new TillError("Start a new sale and try again.");
  const total = parseMoney(row.total);
  const paidNow = row.paid_now == null ? 0 : parseMoney(row.paid_now);
  return {
    orderId: row.id,
    invoiceNumber: row.invoice_number ?? row.public_ref,
    publicRef: row.public_ref,
    receiptToken: row.receipt_token ?? "",
    customerId: row.wholesale_customer_id,
    businessName: row.business_name ?? "",
    total,
    savings: parseMoney(row.savings),
    paidNow,
    onAccount: parseMoney(total - paidNow),
    dueDate: row.due_date,
    method: (row.method as PaymentMethod | null) ?? null,
    change: row.change_given == null ? 0 : parseMoney(row.change_given),
    itemCount: Number(row.items),
    fulfilment: row.delivery_method === "delivery" ? "delivery" : row.status === "collected" ? "take_now" : "pickup",
    duplicate: true,
  };
}

/**
 * A wholesale sale to a known customer: tier prices, stock off the shelf once, an invoice number,
 * and any amount not paid now put on the customer's account after a credit check.
 */
export async function createWholesaleSale(input: WholesaleSaleInput, actorUserId: string): Promise<WholesaleSale> {
  const key = String(input.idempotencyKey ?? "").trim();
  if (key.length < 8 || key.length > 100) throw new TillError("Start a new sale and try again.");
  if (!isUuid(String(input.customerId))) throw new TillError("Pick the wholesale customer first.");
  const lines = cleanLines(input.lines);
  const paidNowInput = Number(input.paidNow);
  if (!Number.isFinite(paidNowInput) || paidNowInput < 0) throw new TillError("Enter how much they are paying now, or 0.");
  const paidNowRequested = parseMoney(paidNowInput);
  let method: PaymentMethod | null = null;
  const reference = input.reference?.trim().slice(0, 120) || null;
  let fulfilment;
  try {
    fulfilment = cleanFulfilment(input);
  } catch (error) {
    throw new TillError(error instanceof Error ? error.message : "Check how the goods are going out.");
  }
  if (paidNowRequested > 0) {
    if (!(PAYMENT_METHODS as readonly string[]).includes(String(input.method))) throw new TillError("Pick how they are paying.");
    method = input.method as PaymentMethod;
    if (method !== "cash" && (!reference || reference.length < 4)) {
      throw new TillError(
        method === "card"
          ? "Enter the approval code from the card machine."
          : method === "cheque"
            ? "Enter the cheque number."
            : "Enter the transaction ID so the payment can be checked.",
      );
    }
  }

  try {
    return await withTransaction(async (db) => {
      const prior = await existingSale(db, key);
      if (prior) return prior;

      const shiftId = await requireOpenShift(db, actorUserId);
      const priced = await quoteBasket("wholesale", lines, db);
      const fee = fulfilment.fee;
      const total = parseMoney(priced.subtotal + fee);
      if (Math.round(total * 100) !== Math.round(Number(input.expectedTotal) * 100)) {
        throw new TillError(`Prices changed while you were selling. The total is now GH₵${total.toFixed(2)}. Check it with the customer.`);
      }
      if (paidNowRequested > total) throw new TillError("They are paying more than the total. Take the extra on the customer's account page.");
      const paidNow = paidNowRequested;
      const onAccount = parseMoney(total - paidNow);

      const credit = await lockCustomerCredit(db, input.customerId, onAccount);
      if (credit.customer.status === "blocked") throw new TillError(creditProblemText("blocked", credit.available));
      if (!credit.ok) {
        throw new TillError(credit.problems.map((problem) => creditProblemText(problem, credit.available)).join(" "));
      }

      let amountTendered: number | null = null;
      let change = 0;
      if (method === "cash") {
        const tendered = input.amountTendered == null || String(input.amountTendered) === "" ? paidNow : Number(input.amountTendered);
        if (!Number.isFinite(tendered) || Math.round(tendered * 100) < Math.round(paidNow * 100)) {
          throw new TillError("The cash taken is less than the amount being paid now.");
        }
        if (tendered > paidNow + 10_000) throw new TillError("Check the cash amount. It is far more than what they are paying.");
        amountTendered = parseMoney(tendered);
        change = parseMoney(tendered - paidNow);
      }

      const now = new Date();
      const dueDate = onAccount > 0 ? (dueDateFrom(now, credit.customer.paymentTermsDays) ?? now.toISOString().slice(0, 10)) : null;
      const orderId = (await db.query<{ id: string }>(sql`SELECT gen_random_uuid() AS id`)).rows[0]!.id;
      const invoiceNumber = `INV-${(await db.query<{ n: string }>(sql`SELECT nextval('invoice_number_seq')::text AS n`)).rows[0]!.n}`;
      const ref = publicRef();
      const receiptToken = randomBytes(18).toString("base64url");
      const customer = await db.query<{ phone: string; email: string | null }>(
        sql`SELECT phone, email FROM wholesale_customers WHERE id = ${input.customerId}`,
      );

      const walkOut = fulfilment.fulfilment === "take_now";
      const delivery = fulfilment.delivery;
      const orderStatus = walkOut ? "collected" : "paid";
      const deliveryMethod = fulfilment.fulfilment === "delivery" ? "delivery" : "collection";
      const historyNote = walkOut
        ? onAccount > 0
          ? `Wholesale sale at the till. GH₵${onAccount.toFixed(2)} on account.`
          : "Wholesale sale at the till."
        : fulfilment.fulfilment === "pickup"
          ? "Wholesale pickup. Pack it, then it waits at the shop. Stock is already off the shelf."
          : "Wholesale delivery. Pack it, then send it out. Stock is already off the shelf.";
      await db.query(sql`
        INSERT INTO orders (id, public_ref, full_name, phone, email, delivery_method, status, payment_status, subtotal,
                            shipping_amount, total, idempotency_key, channel, wholesale_customer_id, cashier_user_id,
                            shift_id, amount_paid, due_date, invoice_number, receipt_token,
                            address_line1, address_line2, city, region, delivery_instructions,
                            recipient_name, recipient_phone, requested_delivery_on)
        VALUES (${orderId}, ${ref}, ${credit.customer.businessName}, ${delivery?.recipientPhone ?? customer.rows[0]?.phone ?? ""},
                ${customer.rows[0]?.email ?? null}, ${deliveryMethod}, ${orderStatus}, 'unpaid', ${priced.subtotal},
                ${fee}, ${total}, ${key},
                'pos_wholesale', ${input.customerId}, ${actorUserId}, ${shiftId}, 0, ${dueDate}, ${invoiceNumber}, ${receiptToken},
                ${delivery?.addressLine1 ?? null}, ${delivery?.addressLine2 ?? null}, ${delivery?.city ?? null},
                ${delivery?.region ?? null}, ${delivery?.instructions ?? fulfilment.pickupNote},
                ${delivery?.recipientName ?? null}, ${delivery?.recipientPhone ?? null}, ${delivery?.requestedDate ?? null})
      `);
      for (const line of priced.lines) {
        await db.query(sql`
          INSERT INTO order_items (order_id, product_id, variant_id, product_name, sku, unit_price, quantity, line_total,
                                   pricing_source, wholesale_tier_id, retail_unit_price, unit_cost)
          VALUES (${orderId}, ${line.productId}, ${line.variantId}, ${line.name}, ${line.sku}, ${line.unitPrice},
                  ${line.quantity}, ${line.lineTotal}, ${line.pricingSource}, ${line.tierId}, ${line.retailUnitPrice},
                  ${line.unitCost})
        `);
      }
      try {
        await sellOrderLines(db, { orderId, source: "wholesale_sale", actorUserId });
      } catch (error) {
        if (!(error instanceof StockShortError)) throw error;
        const nameFor = (sku: string) => priced.lines.find((line) => line.sku === sku)?.name ?? sku;
        throw new StockShortError(error.shortages.map((s) => ({ ...s, sku: nameFor(s.sku) })));
      }

      if (paidNow > 0 && method) {
        const payment = await db.query<{ id: string }>(sql`
          INSERT INTO payments (order_id, wholesale_customer_id, provider, provider_ref, amount, status, method,
                                recorded_by, shift_id, idempotency_key, amount_tendered, change_given, provider_verified)
          VALUES (${orderId}, ${input.customerId}, 'pos', ${reference}, ${paidNow}, 'successful', ${method},
                  ${actorUserId}, ${shiftId}, ${`${key}:pay`}, ${amountTendered}, ${method === "cash" ? change : null}, FALSE)
          RETURNING id
        `);
        await db.query(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
        await allocatePayment(db, payment.rows[0]!.id, [{ orderId, amount: paidNow }]);
      }
      await applyUnappliedCredit(db, input.customerId);

      const final = await db.query<{ amount_paid: string }>(sql`SELECT amount_paid::text FROM orders WHERE id = ${orderId}`);
      const status = paymentStatusFor(total, parseMoney(final.rows[0]!.amount_paid));
      await db.query(sql`UPDATE orders SET payment_status = ${status} WHERE id = ${orderId}`);
      await db.query(sql`
        INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
        VALUES (${orderId}, NULL, ${orderStatus}, ${actorUserId}, ${historyNote})
      `);
      await writeAuditLog(
        {
          actorUserId,
          action: "pos.wholesale_sale",
          entityType: "order",
          entityId: orderId,
          metadata: { customerId: input.customerId, invoiceNumber, total, paidNow, onAccount, method, fulfilment: fulfilment.fulfilment },
        },
        db,
      );
      return {
        orderId,
        invoiceNumber,
        publicRef: ref,
        receiptToken,
        customerId: input.customerId,
        businessName: credit.customer.businessName,
        total,
        savings: priced.savings,
        paidNow,
        onAccount,
        dueDate,
        method,
        change,
        itemCount: priced.lines.reduce((sum, line) => sum + line.quantity, 0),
        fulfilment: fulfilment.fulfilment,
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
    if (error instanceof PricingError || error instanceof ShiftError) throw new TillError(error.message);
    if ((error as { code?: string }).code === "23505") {
      const prior = await withTransaction((db) => existingSale(db, key));
      if (prior) return prior;
    }
    throw error;
  }
}
