import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { createReturn, ReturnError } from "@/server/orders/returns";
import { ApprovalError } from "@/server/pos/approvals";
import { createTillSale } from "@/server/pos/sale";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";
import { createWholesaleSale } from "@/server/pos/wholesale-sale";
import { createWholesaleCustomer, getWholesaleCustomer, updateCreditTerms } from "@/server/wholesale/customers";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Return tests only run against a local database.");
}

const tag = `ret-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
const productIds: string[] = [];
const customerIds: string[] = [];
const orderIds: string[] = [];

async function product(price = 50, onHand = 20) {
  const sku = `${tag}-${productIds.length}`;
  const id = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price, wholesale_enabled, wholesale_min_qty)
      VALUES (${`Return pot ${productIds.length}`}, ${sku}, ${sku}, ${price}, TRUE, 20, TRUE, 10)
      RETURNING id
    `)
  ).rows[0].id;
  productIds.push(id);
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${id}, ${onHand})`);
  await query(sql`
    INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price) VALUES (${id}, 10, NULL, 40)
  `);
  return id;
}

async function onHand(productId: string) {
  return (await query<{ on_hand: number }>(sql`SELECT on_hand FROM inventory WHERE product_id = ${productId}`)).rows[0].on_hand;
}

async function lineId(orderId: string) {
  return (await query<{ id: string }>(sql`SELECT id FROM order_items WHERE order_id = ${orderId}`)).rows[0].id;
}

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
});

after(async () => {
  if (orderIds.length > 0) {
    await query(sql`DELETE FROM returns WHERE order_id = ANY(${orderIds}::uuid[])`);
    await query(sql`DELETE FROM payments WHERE order_id = ANY(${orderIds}::uuid[])`);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${orderIds}::text[])`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orderIds}::uuid[])`);
  }
  if (customerIds.length > 0) {
    await query(sql`DELETE FROM payments WHERE wholesale_customer_id = ANY(${customerIds}::uuid[])`);
    await query(sql`DELETE FROM wholesale_customers WHERE id = ANY(${customerIds}::uuid[])`);
  }
  if (productIds.length > 0) await query(sql`DELETE FROM products WHERE id = ANY(${productIds}::uuid[])`);
  if (shift?.created) {
    await query(sql`DELETE FROM cash_movements WHERE shift_id = ${shift.id} AND reason LIKE 'Return:%'`);
  }
  await dropTestShift(shift);
  await getPool().end();
});

test("cash comes back once across two returns, and good stock goes on the shelf", async () => {
  const productId = await product(50, 10);
  const sale = await createTillSale(
    {
      lines: [{ productId, variantId: null, quantity: 4 }],
      method: "cash",
      amountTendered: 200,
      idempotencyKey: randomUUID(),
      expectedTotal: 200,
    },
    staffId,
  );
  orderIds.push(sale.orderId);
  assert.equal(await onHand(productId), 6);
  const paidOutBefore = (
    await query<{ amount: string }>(sql`
      SELECT COALESCE(SUM(amount), 0)::text AS amount FROM cash_movements
       WHERE shift_id = ${shift!.id} AND kind = 'pay_out' AND reason LIKE 'Return:%'
    `)
  ).rows[0].amount;
  const item = await lineId(sale.orderId);

  const key = randomUUID();
  const first = await createReturn({
    orderId: sale.orderId,
    lines: [{ orderItemId: item, quantity: 1, condition: "restock" }],
    reason: "One pot came back",
    refundMethod: "cash",
    idempotencyKey: key,
    actorUserId: staffId,
    canRefund: true,
  });
  assert.equal(first.cashRefund, 50);
  assert.equal(first.credit, 0);
  assert.equal(await onHand(productId), 7);
  const replay = await createReturn({
    orderId: sale.orderId,
    lines: [{ orderItemId: item, quantity: 1, condition: "restock" }],
    reason: "One pot came back",
    refundMethod: "cash",
    idempotencyKey: key,
    actorUserId: staffId,
    canRefund: true,
  });
  assert.equal(replay.duplicate, true);
  assert.equal(await onHand(productId), 7);

  const rest = await createReturn({
    orderId: sale.orderId,
    lines: [{ orderItemId: item, quantity: 3, condition: "restock" }],
    reason: "The rest came back",
    refundMethod: "cash",
    idempotencyKey: randomUUID(),
    actorUserId: staffId,
    canRefund: true,
  });
  assert.equal(rest.cashRefund, 150);
  assert.equal(first.cashRefund + rest.cashRefund, 200);
  assert.equal(await onHand(productId), 10);
  const order = (
    await query<{ status: string; payment_status: string; amount_paid: string; returned_value: string }>(sql`
      SELECT status, payment_status, amount_paid::text, returned_value::text FROM orders WHERE id = ${sale.orderId}
    `)
  ).rows[0];
  assert.equal(order.status, "refunded");
  assert.equal(order.payment_status, "refunded");
  assert.equal(order.returned_value, "200.00");
  assert.equal(order.amount_paid, "0.00");
  const paidOut = (
    await query<{ amount: string }>(sql`
      SELECT COALESCE(SUM(amount), 0)::text AS amount FROM cash_movements
       WHERE shift_id = ${shift!.id} AND kind = 'pay_out' AND reason LIKE 'Return:%'
    `)
  ).rows[0].amount;
  assert.equal(Number(paidOut) - Number(paidOutBefore), 200);
});

test("damaged goods stay off the shelf, and a return cannot exceed what was sold", async () => {
  const productId = await product(40, 8);
  const sale = await createTillSale(
    {
      lines: [{ productId, variantId: null, quantity: 2 }],
      method: "cash",
      amountTendered: 80,
      idempotencyKey: randomUUID(),
      expectedTotal: 80,
    },
    staffId,
  );
  orderIds.push(sale.orderId);
  const item = await lineId(sale.orderId);
  const damaged = await createReturn({
    orderId: sale.orderId,
    lines: [{ orderItemId: item, quantity: 2, condition: "damaged" }],
    reason: "Both pots cracked",
    refundMethod: "cash",
    idempotencyKey: randomUUID(),
    actorUserId: staffId,
    canRefund: true,
  });
  assert.equal(damaged.cashRefund, 80);
  assert.equal(await onHand(productId), 6);
  const sources = (
    await query<{ source: string }>(sql`
      SELECT source FROM inventory_movements WHERE order_id = ${sale.orderId} ORDER BY id
    `)
  ).rows.map((row) => row.source);
  assert.deepEqual(sources, ["pos_sale", "return", "damaged"]);
  await assert.rejects(
    createReturn({
      orderId: sale.orderId,
      lines: [{ orderItemId: item, quantity: 1, condition: "restock" }],
      reason: "Nothing left",
      refundMethod: "cash",
      idempotencyKey: randomUUID(),
      actorUserId: staffId,
      canRefund: true,
    }),
    (error: Error) => error instanceof ReturnError,
  );
});

test("a wholesale return reduces what is owed before any cash goes back", async () => {
  const productId = await product();
  const customerId = await createWholesaleCustomer(
    { businessName: `Return buyer ${tag}`, contactName: "Ama", phone: `056${String(Date.now()).slice(-7)}` },
    staffId,
  );
  customerIds.push(customerId);
  await updateCreditTerms(customerId, { status: "active", creditLimit: 5000, paymentTermsDays: 14, reason: "Test terms" }, staffId);
  const sale = await createWholesaleSale(
    {
      customerId,
      lines: [{ productId, variantId: null, quantity: 10 }],
      paidNow: 100,
      method: "cash",
      idempotencyKey: randomUUID(),
      expectedTotal: 400,
      fulfilment: "take_now",
    },
    staffId,
  );
  orderIds.push(sale.orderId);
  assert.equal((await getWholesaleCustomer(customerId))?.owed, 300);
  const item = await lineId(sale.orderId);
  const part = await createReturn({
    orderId: sale.orderId,
    lines: [{ orderItemId: item, quantity: 4, condition: "restock" }],
    reason: "Four came back",
    refundMethod: "none",
    idempotencyKey: randomUUID(),
    actorUserId: staffId,
    canRefund: true,
  });
  assert.equal(part.cashRefund, 0);
  assert.equal(part.credit, 160);
  assert.equal((await getWholesaleCustomer(customerId))?.owed, 140);
  assert.equal(await onHand(productId), 14);

  await assert.rejects(
    createReturn({
      orderId: sale.orderId,
      lines: [{ orderItemId: item, quantity: 6, condition: "restock" }],
      reason: "Needs a manager",
      refundMethod: "cash",
      idempotencyKey: randomUUID(),
      actorUserId: staffId,
      canRefund: false,
    }),
    (error: Error) => error instanceof ApprovalError,
  );
  assert.equal(await onHand(productId), 14);
});
