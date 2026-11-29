import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query, withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { lockAndReserve, lockStockForLines } from "@/server/inventory/service";
import { markOrderPaid, recordManualPayment } from "@/server/checkout/service";
import { transitionOrder } from "@/server/orders/service";
import { releaseExpiredOrders } from "@/server/checkout/expire";

const databaseUrl = process.env.DATABASE_URL ?? "";
const host = databaseUrl ? new URL(databaseUrl).hostname : "";
if (!["127.0.0.1", "localhost"].includes(host)) {
  throw new Error("Stock flow tests only run against a local database.");
}
for (const key of ["SMTP_HOST", "SMTP_FROM", "RESEND_API_KEY", "MOOLRE_API_USER", "MOOLRE_API_PUBKEY", "MOOLRE_ACCOUNT_NUMBER"]) {
  delete process.env[key];
}


const tag = `stockflow-${Date.now()}`;
let productId = "";
let inventoryId = "";
let staffId = "";
const orderIds: string[] = [];

async function stock() {
  const row = await query<{ on_hand: number; reserved: number }>(
    sql`SELECT on_hand, reserved FROM inventory WHERE id = ${inventoryId}`,
  );
  return row.rows[0];
}

async function setStock(onHand: number) {
  await query(sql`UPDATE inventory SET on_hand = ${onHand}, reserved = 0 WHERE id = ${inventoryId}`);
}

async function placeTestOrder(quantity: number, opts: { ageMinutes?: number; reserve?: boolean } = {}) {
  const orderId = randomUUID();
  const ref = `AK-TEST-${randomUUID().slice(0, 8).toUpperCase()}`;
  const total = 50 * quantity;
  await withTransaction(async (db) => {
    await db.query(sql`
      INSERT INTO orders (id, public_ref, full_name, phone, delivery_method, status, payment_status,
                          subtotal, shipping_amount, total, idempotency_key, created_at)
      VALUES (${orderId}, ${ref}, 'Stock Flow Test', '0240000000', 'collection', 'pending_payment', 'pending',
              ${total}, 0, ${total}, ${`${tag}-${orderId}`},
              now() - make_interval(mins => ${opts.ageMinutes ?? 0}))
    `);
    await db.query(sql`
      INSERT INTO order_items (order_id, product_id, product_name, sku, unit_price, quantity, line_total)
      VALUES (${orderId}, ${productId}, 'Stock flow pot', ${tag}, 50, ${quantity}, ${total})
    `);
    if (opts.reserve === false) return;
    await lockStockForLines(db, [{ productId, variantId: null }]);
    await lockAndReserve(db, { productId, variantId: null, quantity, orderId });
  });
  orderIds.push(orderId);
  return { orderId, ref, total };
}

async function orderState(orderId: string) {
  const row = await query<{ status: string; payment_status: string }>(
    sql`SELECT status, payment_status FROM orders WHERE id = ${orderId}`,
  );
  return row.rows[0];
}

async function saleMovements(orderId: string) {
  const row = await query<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM inventory_movements WHERE order_id = ${orderId} AND source = 'sale'`,
  );
  return Number(row.rows[0]?.n ?? 0);
}

function pay(ref: string, total: number, eventId: string = randomUUID()) {
  return markOrderPaid({
    publicRef: ref,
    providerRef: ref,
    providerEventId: eventId,
    provider: "test",
    amountGhs: total,
    payload: {},
  });
}

before(async () => {
  const staff = await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`);
  staffId = staff.rows[0]?.id ?? "";
  assert.ok(staffId, "local database needs one staff user");
  const product = await query<{ id: string }>(sql`
    INSERT INTO products (name, slug, sku, price, is_active)
    VALUES ('Stock flow pot', ${tag}, ${tag}, 50, TRUE)
    RETURNING id
  `);
  productId = product.rows[0].id;
  const inv = await query<{ id: string }>(sql`
    INSERT INTO inventory (product_id, on_hand, reserved) VALUES (${productId}, 3, 0) RETURNING id
  `);
  inventoryId = inv.rows[0].id;
});

after(async () => {
  if (orderIds.length) {
    await query(sql`DELETE FROM payment_events WHERE provider = 'test'`);
    await query(sql`DELETE FROM payments WHERE order_id = ANY(${orderIds}::uuid[])`);
    await query(sql`DELETE FROM notification_sends WHERE split_part(event, ':', 2) = ANY(${orderIds})`);
    await query(sql`DELETE FROM inventory_movements WHERE order_id = ANY(${orderIds}::uuid[])`);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${orderIds})`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orderIds}::uuid[])`);
  }
  if (inventoryId) await query(sql`DELETE FROM inventory_movements WHERE inventory_id = ${inventoryId}`);
  if (productId) await query(sql`DELETE FROM products WHERE id = ${productId}`);
  await getPool().end();
});

test("a paid order takes stock off exactly once, even when payment is reported twice", async () => {
  await setStock(3);
  const order = await placeTestOrder(2);
  assert.deepEqual(await stock(), { on_hand: 3, reserved: 2 });
  await pay(order.ref, order.total, "same-event");
  await pay(order.ref, order.total, "same-event");
  await pay(order.ref, order.total, "another-event");
  assert.deepEqual(await stock(), { on_hand: 1, reserved: 0 });
  assert.equal(await saleMovements(order.orderId), 1);
  const paid = await query<{ amount_paid: string }>(sql`SELECT amount_paid::text FROM orders WHERE id = ${order.orderId}`);
  assert.equal(Number(paid.rows[0]?.amount_paid), order.total);
});

test("two shoppers racing for the last unit: only one gets it", async () => {
  await setStock(1);
  const results = await Promise.allSettled([placeTestOrder(1), placeTestOrder(1)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(await stock(), { on_hand: 1, reserved: 1 });
});

test("cancelling an unpaid order frees its stock once", async () => {
  await setStock(5);
  const order = await placeTestOrder(2);
  await transitionOrder({ orderId: order.orderId, toStatus: "cancelled", actorUserId: staffId });
  assert.deepEqual(await stock(), { on_hand: 5, reserved: 0 });
  assert.deepEqual(await orderState(order.orderId), { status: "cancelled", payment_status: "failed" });
  await assert.rejects(transitionOrder({ orderId: order.orderId, toStatus: "cancelled", actorUserId: staffId }));
  assert.deepEqual(await stock(), { on_hand: 5, reserved: 0 });
});

test("an unpaid order cannot be marked paid with a status button", async () => {
  await setStock(5);
  const order = await placeTestOrder(1);
  await assert.rejects(transitionOrder({ orderId: order.orderId, toStatus: "paid", actorUserId: staffId }));
});

test("orders unpaid for 2 hours are cancelled and their stock is freed", async () => {
  await setStock(4);
  const old = await placeTestOrder(2, { ageMinutes: 130 });
  const fresh = await placeTestOrder(1, { ageMinutes: 10 });
  const released = await releaseExpiredOrders();
  assert.ok(released >= 1);
  assert.equal((await orderState(old.orderId)).status, "cancelled");
  assert.equal((await orderState(fresh.orderId)).status, "pending_payment");
  assert.deepEqual(await stock(), { on_hand: 4, reserved: 1 });
});

test("money arriving after expiry revives the order when stock is still there", async () => {
  await setStock(3);
  const order = await placeTestOrder(1, { ageMinutes: 130 });
  await releaseExpiredOrders();
  assert.deepEqual(await stock(), { on_hand: 3, reserved: 0 });
  await pay(order.ref, order.total);
  assert.deepEqual(await orderState(order.orderId), { status: "paid", payment_status: "paid" });
  assert.deepEqual(await stock(), { on_hand: 2, reserved: 0 });
  assert.equal(await saleMovements(order.orderId), 1);
});

test("money arriving after the stock is gone is recorded for refund, stock untouched", async () => {
  await setStock(1);
  const order = await placeTestOrder(1, { ageMinutes: 130 });
  await releaseExpiredOrders();
  const rival = await placeTestOrder(1);
  await pay(rival.ref, rival.total);
  assert.deepEqual(await stock(), { on_hand: 0, reserved: 0 });

  await pay(order.ref, order.total);
  assert.deepEqual(await orderState(order.orderId), { status: "cancelled", payment_status: "paid" });
  assert.deepEqual(await stock(), { on_hand: 0, reserved: 0 });

  await transitionOrder({ orderId: order.orderId, toStatus: "refunded", actorUserId: staffId });
  assert.deepEqual(await orderState(order.orderId), { status: "refunded", payment_status: "refunded" });
  assert.deepEqual(await stock(), { on_hand: 0, reserved: 0 });
});

test("staff cannot record a manual payment on a cancelled order", async () => {
  await setStock(2);
  const order = await placeTestOrder(1);
  await transitionOrder({ orderId: order.orderId, toStatus: "cancelled", actorUserId: staffId });
  await assert.rejects(
    recordManualPayment({ orderId: order.orderId, providerRef: "BANK-1", actorUserId: staffId, note: "test" }),
    /cancelled or refunded/,
  );
  assert.deepEqual(await stock(), { on_hand: 2, reserved: 0 });
});

test("an old order that never reserved stock reserves it when paid, then sells once", async () => {
  await setStock(2);
  const order = await placeTestOrder(1, { reserve: false });
  assert.deepEqual(await stock(), { on_hand: 2, reserved: 0 });
  await pay(order.ref, order.total);
  assert.deepEqual(await orderState(order.orderId), { status: "paid", payment_status: "paid" });
  assert.deepEqual(await stock(), { on_hand: 1, reserved: 0 });
});

test("a manual payment is refused when the stock for an unreserved order is gone", async () => {
  await setStock(0);
  const order = await placeTestOrder(1, { reserve: false });
  await assert.rejects(
    recordManualPayment({ orderId: order.orderId, providerRef: "BANK-2", actorUserId: staffId, note: "test" }),
    /Not enough stock/,
  );
  assert.deepEqual(await orderState(order.orderId), { status: "pending_payment", payment_status: "pending" });
});

test("a refund puts back exactly what was sold, once", async () => {
  await setStock(4);
  const order = await placeTestOrder(3);
  await pay(order.ref, order.total);
  assert.deepEqual(await stock(), { on_hand: 1, reserved: 0 });
  await transitionOrder({ orderId: order.orderId, toStatus: "refunded", actorUserId: staffId });
  assert.deepEqual(await stock(), { on_hand: 4, reserved: 0 });
  await assert.rejects(transitionOrder({ orderId: order.orderId, toStatus: "refunded", actorUserId: staffId }));
  assert.deepEqual(await stock(), { on_hand: 4, reserved: 0 });
});
