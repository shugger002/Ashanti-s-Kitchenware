import { randomBytes } from "node:crypto";
import { z } from "zod";
import { parseMoney } from "@/lib/money";
import { query, withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import {
  convertReservationToSale,
  lockAndReserve,
  lockStockForLines,
  orderHoldsAllStock,
  releaseReservation,
  reserveOrderLines,
} from "@/server/inventory/service";
import { getPaymentProvider } from "@/server/payments";
import { getAppUrl } from "@/server/env";
import { writeAuditLog } from "@/server/auth/audit";
import { isDemoListing } from "@/lib/listing";
import { sendPaidOrderEmails } from "@/server/notifications/order-mail";
import { assertCheckoutOpen } from "@/server/ops/settings";
import { quoteCoupon } from "@/server/coupons/service";
import { listActiveShippingRates, resolveShippingAmount } from "@/server/shipping/service";

const noHeaderBreaks = (value: string) => !/[\r\n\0]/.test(value);

export const checkoutSchema = z.object({
  fullName: z.string().trim().min(2).max(120).refine(noHeaderBreaks),
  email: z.string().trim().email().refine(noHeaderBreaks),
  phone: z.string().trim().min(9).max(20).refine(noHeaderBreaks),
  deliveryMethod: z.enum(["delivery", "collection"]),
  addressLine1: z.string().trim().max(200).optional(),
  addressLine2: z.string().trim().max(200).optional(),
  city: z.string().trim().max(80).optional(),
  region: z.string().trim().max(80).optional(),
  deliveryInstructions: z.string().trim().max(500).optional(),
  shippingRateId: z.string().uuid().optional(),
  couponCode: z.string().trim().max(40).optional(),
  idempotencyKey: z.string().min(8).max(80),
  paymentProvider: z.enum(["hubtel", "moolre", "paystack"]).optional(),
  momoChannel: z.enum(["13", "6", "7"]).optional(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        variantId: z.string().uuid().nullable(),
        quantity: z.number().int().min(1).max(99),
      }),
    )
    .min(1),
});

export type CheckoutInput = z.infer<typeof checkoutSchema>;

export function publicRef(): string {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `AK-${stamp}-${randomBytes(8).toString("hex").toUpperCase()}`;
}

export async function placeOrder(input: CheckoutInput, sessionCustomerId?: string) {
  await assertCheckoutOpen();
  const parsed = checkoutSchema.parse(input);
  if (parsed.deliveryMethod === "delivery") {
    if (!parsed.addressLine1 || !parsed.city || !parsed.region) {
      throw new Error("Delivery address, city, and region are required");
    }
  }

  const existing = await query<{
    id: string;
    public_ref: string;
    payment_status: string;
  }>(sql`SELECT id, public_ref, payment_status FROM orders WHERE idempotency_key = ${parsed.idempotencyKey}`);
  if (existing.rows[0]) {
    const row = existing.rows[0];
    if (row.payment_status === "paid") {
      return {
        orderId: row.id,
        publicRef: row.public_ref,
        redirectUrl: `${getAppUrl()}/checkout/success?ref=${encodeURIComponent(row.public_ref)}`,
        provider: getPaymentProvider(parsed.paymentProvider).id,
        alreadyExisted: true as const,
      };
    }
    const details = await query<{
      email: string | null;
      full_name: string;
      phone: string;
      total: string;
    }>(sql`SELECT email, full_name, phone, total::text FROM orders WHERE id = ${row.id}`);
    const d = details.rows[0];
    if (!d) {
      return { orderId: row.id, publicRef: row.public_ref, alreadyExisted: true as const };
    }
    const resumeProvider = getPaymentProvider(parsed.paymentProvider);
    if (resumeProvider.id === "disabled") {
      throw new Error("Online payment is not configured. Call or WhatsApp the shop to place an order.");
    }
    const intent = await resumeProvider.createIntent({
      orderId: row.id,
      publicRef: row.public_ref,
      email: d.email || "orders@ashantisakitchenware.com",
      fullName: d.full_name,
      phone: d.phone,
      amountGhs: Number(d.total),
      callbackUrl: `${getAppUrl()}/checkout/success?ref=${encodeURIComponent(row.public_ref)}`,
      momoChannel: parsed.momoChannel,
    });
    await query(sql`
      INSERT INTO payments (order_id, provider, provider_ref, amount, status)
       VALUES (${row.id},${intent.provider},${intent.providerRef},${d.total},${intent.status})
    `);
    return {
      orderId: row.id,
      publicRef: row.public_ref,
      redirectUrl: intent.redirectUrl,
      provider: intent.provider,
      alreadyExisted: true as const,
    };
  }

  let shippingAmount = 0;
  let deliveryInstructions = parsed.deliveryInstructions?.trim() || null;
  if (parsed.deliveryMethod === "delivery") {
    const rates = await listActiveShippingRates();
    if (rates.length === 0) {
      deliveryInstructions = [parsed.deliveryInstructions, "Delivery charge and timing to be confirmed on WhatsApp."]
        .filter((part) => part && part.trim())
        .join(" ");
    } else {
      const resolved = resolveShippingAmount(rates, parsed.shippingRateId);
      shippingAmount = resolved.amount;
    }
  }

  const provider = getPaymentProvider(parsed.paymentProvider);
  if (provider.id === "disabled") {
    throw new Error("Online payment is not configured. Call or WhatsApp the shop to place an order.");
  }

  const createOrder = () => withTransaction(async (db) => {
    let customerId = sessionCustomerId;
    if (customerId) {
      const owned = await db.query<{ id: string }>(
        sql`SELECT id FROM customers WHERE id = ${customerId} AND password_hash IS NOT NULL`,
      );
      if (!owned.rows[0]) throw new Error("Account not found");
      await db.query(sql`
        UPDATE customers SET full_name = ${parsed.fullName}, phone = ${parsed.phone}, email = COALESCE(${parsed.email || null}, email) WHERE id = ${customerId}
      `);
    } else {
      const inserted = await db.query<{ id: string }>(sql`
        INSERT INTO customers (email, full_name, phone)
         VALUES (${parsed.email || null}, ${parsed.fullName}, ${parsed.phone})
         RETURNING id
      `);
      customerId = inserted.rows[0].id;
    }
    if (!customerId) throw new Error("Could not attach customer");

    const orderIdResult = await db.query<{ id: string }>(sql`SELECT gen_random_uuid() AS id`);
    const orderId = orderIdResult.rows[0].id;
    const ref = publicRef();

    let subtotal = 0;
    const lines: {
      productId: string;
      variantId: string | null;
      name: string;
      sku: string;
      unitPrice: number;
      quantity: number;
    }[] = [];

    for (const item of parsed.items) {
      const product = await db.query<{
        id: string;
        name: string;
        sku: string;
        slug: string;
        price: string;
        sale_price: string | null;
        is_active: boolean;
        archived_at: Date | null;
      }>(sql`
        SELECT id, name, sku, slug, price::text, sale_price::text, is_active, archived_at
         FROM products WHERE id = ${item.productId}
      `);
      const p = product.rows[0];
      if (!p || !p.is_active || p.archived_at) {
        throw new Error("One or more products are no longer available");
      }
      if (isDemoListing(p.sku, p.slug)) {
        throw new Error("Demo listings are not for sale. Ask the shop for photographed stock.");
      }
      let sku = p.sku;
      let name = p.name;
      let unit = parseMoney(p.sale_price ?? p.price);
      if (item.variantId) {
        const variant = await db.query<{
          sku: string;
          name: string;
          price_override: string | null;
          is_active: boolean;
        }>(
          sql`SELECT sku, name, price_override::text, is_active FROM product_variants WHERE id = ${item.variantId} AND product_id = ${item.productId}`,
        );
        const v = variant.rows[0];
        if (!v || !v.is_active) throw new Error("Selected option is unavailable");
        sku = v.sku;
        name = `${p.name}, ${v.name}`;
        if (v.price_override) unit = parseMoney(v.price_override);
      }
      subtotal += unit * item.quantity;
      lines.push({
        productId: p.id,
        variantId: item.variantId,
        name,
        sku,
        unitPrice: unit,
        quantity: item.quantity,
      });
    }

    const quoted = parsed.couponCode ? await quoteCoupon(parsed.couponCode, subtotal) : null;
    const discountAmount = quoted?.discount ?? 0;
    if (quoted) {
      const used = await db.query(sql`
        UPDATE coupons
         SET uses = uses + 1
         WHERE id = ${quoted.id}
           AND is_active = TRUE
           AND (max_uses IS NULL OR uses < max_uses)
         RETURNING id
      `);
      if (!used.rows[0]) throw new Error("That code has been used up.");
    }
    const total = parseMoney(Math.max(0, subtotal - discountAmount + shippingAmount));
    await db.query(sql`
      INSERT INTO orders (
         id, public_ref, customer_id, email, full_name, phone, delivery_method,
         address_line1, address_line2, city, region, delivery_instructions,
         status, payment_status, subtotal, discount_amount, coupon_code, shipping_amount, total, idempotency_key
       ) VALUES (
         ${orderId},${ref},${customerId},${parsed.email || null},${parsed.fullName},${parsed.phone},${parsed.deliveryMethod},${parsed.addressLine1 ?? null},${parsed.addressLine2 ?? null},${parsed.city ?? null},${parsed.region ?? null},${deliveryInstructions},
         'pending_payment','pending',${subtotal},${discountAmount},${quoted?.code ?? null},${shippingAmount},${total},${parsed.idempotencyKey}
       )
    `);
    await lockStockForLines(db, parsed.items);
    for (const item of parsed.items) {
      await lockAndReserve(db, {
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        orderId,
      });
    }
    await db.query(sql`
      INSERT INTO order_status_history (order_id, from_status, to_status, note)
       VALUES (${orderId}, NULL, 'pending_payment', 'Order created')
    `);
    for (const line of lines) {
      await db.query(sql`
        INSERT INTO order_items (
           order_id, product_id, variant_id, product_name, sku, unit_price, quantity, line_total
         ) VALUES (${orderId},${line.productId},${line.variantId},${line.name},${line.sku},${line.unitPrice},${line.quantity},${parseMoney(line.unitPrice * line.quantity)})
      `);
    }

    return { orderId, ref, total, email: parsed.email || "orders@ashantisakitchenware.com" };
  });

  let created: Awaited<ReturnType<typeof createOrder>>;
  try {
    created = await createOrder();
  } catch (error) {
    if (!(error instanceof Error && error.message === "Insufficient stock")) throw error;
    const { releaseExpiredOrders } = await import("@/server/checkout/expire");
    if ((await releaseExpiredOrders()) === 0) throw error;
    created = await createOrder();
  }

  const intent = await provider.createIntent({
    orderId: created.orderId,
    publicRef: created.ref,
    email: created.email,
    fullName: parsed.fullName,
    phone: parsed.phone,
    amountGhs: created.total,
    callbackUrl: `${getAppUrl()}/checkout/success?ref=${encodeURIComponent(created.ref)}`,
    momoChannel: parsed.momoChannel,
  });

  await query(sql`
    INSERT INTO payments (order_id, provider, provider_ref, amount, status)
     VALUES (${created.orderId},${intent.provider},${intent.providerRef},${created.total},${intent.status})
  `);

  return {
    orderId: created.orderId,
    publicRef: created.ref,
    redirectUrl: intent.redirectUrl,
    provider: intent.provider,
    alreadyExisted: false as const,
  };
}

function referenceToStore(
  input: { provider: string; providerRef: string; payload: Record<string, unknown> },
  orderRef: string,
) {
  const data = input.payload.data;
  const fromMoolre =
    input.provider === "moolre" && data && typeof data === "object" && "transactionid" in data
      ? String((data as { transactionid?: string | number | null }).transactionid ?? "")
      : "";
  if (fromMoolre && fromMoolre !== orderRef) return fromMoolre;
  if (input.providerRef && input.providerRef !== orderRef) return input.providerRef;
  return "";
}

export async function markOrderPaid(input: {
  publicRef: string;
  providerRef: string;
  providerEventId: string;
  provider: string;
  amountGhs: number;
  payload: Record<string, unknown>;
}): Promise<void> {
  const paidOrderId = await withTransaction(async (db) => {
    const inserted = await db.query(sql`
      INSERT INTO payment_events (provider, provider_event_id, event_type, payload)
       VALUES (${input.provider}, ${input.providerEventId}, 'charge.success', ${JSON.stringify(input.payload)}::jsonb)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id
    `);
    if (inserted.rowCount === 0) return;

    const order = await db.query<{
      id: string;
      status: string;
      payment_status: string;
      total: string;
      public_ref: string;
    }>(sql`
      SELECT id, status, payment_status, total::text, public_ref FROM orders
       WHERE public_ref = ${input.publicRef}
          OR public_ref = regexp_replace(${input.publicRef}, '\\.m[a-f0-9]{6}$', '', 'i')
          OR id IN (SELECT order_id FROM payments WHERE provider_ref = ${input.publicRef})
       LIMIT 1
       FOR UPDATE
    `);
    const row = order.rows[0];
    if (!row) throw new Error("Order not found");
    if (row.payment_status === "paid" || row.payment_status === "refunded" || row.status === "refunded") return;
    if (parseMoney(row.total) !== parseMoney(input.amountGhs)) {
      throw new Error("Paid amount does not match order total");
    }
    const recordedRef = referenceToStore(input, row.public_ref);
    const markPayments = () =>
      db.query(sql`
        UPDATE payments SET status = 'successful',
               provider_ref = CASE WHEN ${recordedRef} <> '' THEN ${recordedRef} ELSE provider_ref END,
               updated_at = now()
         WHERE order_id = ${row.id}
      `);

    const holds = row.status === "pending_payment" && (await orderHoldsAllStock(db, row.id));
    if (!holds) {
      await releaseReservation(db, { orderId: row.id });
      if (!(await tryReserveAgain(db, row.id))) {
        await markPayments();
        await db.query(
          sql`UPDATE orders SET payment_status = 'paid', status = 'cancelled', amount_paid = total, updated_at = now() WHERE id = ${row.id}`,
        );
        await db.query(sql`
          INSERT INTO order_status_history (order_id, from_status, to_status, note)
           VALUES (${row.id}, ${row.status}, 'cancelled', 'Paid, but the stock is gone. Refund the customer.')
        `);
        await writeAuditLog({
          actorUserId: null,
          action: "payments.no_stock",
          entityType: "order",
          entityId: row.id,
          metadata: { provider: input.provider, amountGhs: input.amountGhs },
        }, db);
        return;
      }
    }

    await db.query(sql`UPDATE orders SET payment_status = 'paid', status = 'paid', amount_paid = total, updated_at = now() WHERE id = ${row.id}`);
    await markPayments();
    await db.query(sql`
      INSERT INTO order_status_history (order_id, from_status, to_status, note)
       VALUES (${row.id}, ${row.status}, 'paid', ${row.status === "cancelled" ? "Payment verified after the order had expired" : "Payment verified"})
    `);
    await convertReservationToSale(db, { orderId: row.id });
    return row.id;
  });
  if (paidOrderId) {
    await sendPaidOrderEmails(paidOrderId);
  }
}

export async function recordManualPayment(input: {
  orderId: string;
  providerRef: string;
  actorUserId: string;
  note: string;
}): Promise<void> {
  const paidOrderId = await withTransaction(async (db) => {
    const order = await db.query<{
      id: string;
      payment_status: string;
      public_ref: string;
      total: string;
      status: string;
    }>(sql`SELECT id, payment_status, public_ref, total::text, status FROM orders WHERE id = ${input.orderId} FOR UPDATE`);
    const row = order.rows[0];
    if (!row) throw new Error("Order not found");
    if (row.payment_status === "paid") return;
    if (row.status !== "pending_payment") {
      throw new Error("This order is cancelled or refunded. Place a new order for this payment.");
    }
    if (!(await orderHoldsAllStock(db, row.id))) {
      await releaseReservation(db, { orderId: row.id });
      if (!(await tryReserveAgain(db, row.id))) {
        throw new Error("Not enough stock left for this order. Restock it first, or refund the customer.");
      }
    }
    await db.query(sql`UPDATE orders SET payment_status = 'paid', status = 'paid', amount_paid = total, updated_at = now() WHERE id = ${row.id}`);
    await db.query(sql`
      INSERT INTO payments (order_id, provider, provider_ref, amount, status)
       VALUES (${row.id}, 'manual', ${input.providerRef}, ${row.total}, 'successful')
    `);
    await db.query(sql`
      INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
       VALUES (${row.id}, 'pending_payment', 'paid', ${input.actorUserId}, ${input.note})
    `);
    await convertReservationToSale(db, { orderId: row.id });
    await writeAuditLog(
      {
        actorUserId: input.actorUserId,
        action: "payments.capture",
        entityType: "order",
        entityId: row.id,
        metadata: { providerRef: input.providerRef },
      },
      db,
    );
    return row.id;
  });
  if (paidOrderId) {
    await sendPaidOrderEmails(paidOrderId);
  }
}

async function tryReserveAgain(db: Db, orderId: string): Promise<boolean> {
  await db.query(sql`SAVEPOINT reserve_again`);
  try {
    await reserveOrderLines(db, { orderId });
    await db.query(sql`RELEASE SAVEPOINT reserve_again`);
    return true;
  } catch (error) {
    await db.query(sql`ROLLBACK TO SAVEPOINT reserve_again`);
    if (error instanceof Error && /Insufficient stock|No inventory record/.test(error.message)) return false;
    throw error;
  }
}

/** Cancels an unpaid order and frees its stock. Call inside the caller's transaction with the order row locked. */
export async function cancelUnpaidOrderTx(
  db: Db,
  input: { orderId: string; fromStatus: string; actorUserId: string | null; note: string },
): Promise<void> {
  await db.query(
    sql`UPDATE orders SET status = 'cancelled', payment_status = 'failed', updated_at = now() WHERE id = ${input.orderId}`,
  );
  await db.query(sql`
    UPDATE payments SET status = 'failed', updated_at = now()
     WHERE order_id = ${input.orderId} AND status IN ('initialized', 'pending')
  `);
  await db.query(sql`
    INSERT INTO order_status_history (order_id, from_status, to_status, actor_user_id, note)
     VALUES (${input.orderId}, ${input.fromStatus}, 'cancelled', ${input.actorUserId}, ${input.note})
  `);
  await releaseReservation(db, { orderId: input.orderId });
}

export async function cancelUnpaidOrder(orderId: string, actorUserId: string | null): Promise<void> {
  await withTransaction(async (db) => {
    const order = await db.query<{ payment_status: string; status: string }>(
      sql`SELECT payment_status, status FROM orders WHERE id = ${orderId} FOR UPDATE`,
    );
    const row = order.rows[0];
    if (!row) throw new Error("Order not found");
    if (row.payment_status === "paid" || row.status !== "pending_payment") {
      throw new Error("Only unpaid orders can be cancelled this way");
    }
    await cancelUnpaidOrderTx(db, { orderId, fromStatus: row.status, actorUserId, note: "Cancelled" });
  });
}
