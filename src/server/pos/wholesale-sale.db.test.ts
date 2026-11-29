import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { createWholesaleSale, type WholesaleSaleInput } from "@/server/pos/wholesale-sale";
import { TillError } from "@/server/pos/sale";
import {
  createWholesaleCustomer,
  getWholesaleCustomer,
  recordCustomerPayment,
  updateCreditTerms,
} from "@/server/wholesale/customers";
import { listOrders, transitionOrder } from "@/server/orders/service";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Wholesale till tests only run against a local database.");
}

const tag = `wsale-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
const productIds: string[] = [];
const customerIds: string[] = [];
let seq = 0;

async function tieredProduct(onHand = 200) {
  seq += 1;
  const sku = `${tag}-${seq}`;
  const id = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price, wholesale_enabled, wholesale_min_qty)
      VALUES (${`Bulk pot ${seq}`}, ${sku}, ${sku}, 100, TRUE, 60, TRUE, 10)
      RETURNING id
    `)
  ).rows[0].id;
  productIds.push(id);
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${id}, ${onHand})`);
  await query(sql`
    INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price)
    VALUES (${id}, 10, 49, 85), (${id}, 50, NULL, 75)
  `);
  return id;
}

async function customer(terms?: { creditLimit: number; paymentTermsDays: number; status?: string }) {
  seq += 1;
  const id = await createWholesaleCustomer(
    { businessName: `Bulk Buyer ${seq} ${tag}`, contactName: "Yaw", phone: `057${String(Date.now()).slice(-5)}${String(seq).padStart(2, "0")}` },
    staffId,
  );
  customerIds.push(id);
  if (terms) {
    await updateCreditTerms(id, { status: "active", ...terms, reason: "Test terms" }, staffId);
  }
  return id;
}

async function onHand(productId: string) {
  return (await query<{ on_hand: number }>(sql`SELECT on_hand FROM inventory WHERE product_id = ${productId}`)).rows[0].on_hand;
}

function sell(input: Partial<WholesaleSaleInput> & Pick<WholesaleSaleInput, "customerId" | "lines" | "expectedTotal" | "paidNow">) {
  return createWholesaleSale({ method: "cash", idempotencyKey: randomUUID(), ...input }, staffId);
}

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
});

after(async () => {
  if (customerIds.length > 0) {
    const orders = (
      await query<{ id: string }>(sql`SELECT id FROM orders WHERE wholesale_customer_id = ANY(${customerIds}::uuid[])`)
    ).rows.map((row) => row.id);
    await query(sql`DELETE FROM payments WHERE wholesale_customer_id = ANY(${customerIds}::uuid[])`);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${[...orders, ...customerIds]}::text[])`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orders}::uuid[])`);
    await query(sql`DELETE FROM wholesale_customers WHERE id = ANY(${customerIds}::uuid[])`);
  }
  if (productIds.length > 0) await query(sql`DELETE FROM products WHERE id = ANY(${productIds}::uuid[])`);
  await dropTestShift(shift);
  await getPool().end();
});

test("a wholesale sale paid in full uses tier prices, gets an invoice number and takes stock once", async () => {
  const productId = await tieredProduct();
  const customerId = await customer();
  const sale = await sell({ customerId, lines: [{ productId, variantId: null, quantity: 12 }], expectedTotal: 1020, paidNow: 1020, amountTendered: 1050 });
  assert.match(sale.invoiceNumber, /^INV-\d+$/);
  assert.equal(sale.total, 1020);
  assert.equal(sale.savings, 180);
  assert.equal(sale.change, 30);
  assert.equal(sale.onAccount, 0);
  assert.equal(sale.dueDate, null);
  assert.equal(await onHand(productId), 188);

  const order = (
    await query<{ channel: string; payment_status: string; amount_paid: string; invoice_number: string; status: string }>(sql`
      SELECT channel, payment_status, amount_paid::text, invoice_number, status FROM orders WHERE id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(order, {
    channel: "pos_wholesale",
    payment_status: "paid",
    amount_paid: "1020.00",
    invoice_number: sale.invoiceNumber,
    status: "collected",
  });
  const item = (
    await query<{ pricing_source: string; wholesale_tier_id: string | null; unit_price: string; retail_unit_price: string }>(sql`
      SELECT pricing_source, wholesale_tier_id, unit_price::text, retail_unit_price::text FROM order_items WHERE order_id = ${sale.orderId}
    `)
  ).rows[0];
  assert.equal(item.pricing_source, "wholesale_tier");
  assert.ok(item.wholesale_tier_id);
  assert.equal(item.unit_price, "85.00");
  assert.equal(item.retail_unit_price, "100.00");
  const moves = await query<{ source: string }>(sql`SELECT source FROM inventory_movements WHERE order_id = ${sale.orderId}`);
  assert.deepEqual(moves.rows, [{ source: "wholesale_sale" }]);
});

test("a part payment puts the rest on account with a due date", async () => {
  const productId = await tieredProduct();
  const customerId = await customer({ creditLimit: 2000, paymentTermsDays: 30 });
  const sale = await sell({
    customerId,
    lines: [{ productId, variantId: null, quantity: 12 }],
    expectedTotal: 1020,
    paidNow: 300,
    method: "momo",
    reference: "MP-778899",
  });
  assert.equal(sale.onAccount, 720);
  const expectedDue = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  assert.equal(sale.dueDate, expectedDue);
  const detail = await getWholesaleCustomer(customerId);
  assert.equal(detail?.owed, 720);
  assert.equal(detail?.creditLeft, 1280);
  assert.equal(detail?.invoices[0].paymentStatus, "partially_paid");

  await recordCustomerPayment({ customerId, amount: 720, method: "cash", idempotencyKey: randomUUID() }, staffId);
  assert.equal((await getWholesaleCustomer(customerId))?.invoices[0].paymentStatus, "paid");
});

test("refuses a sale that goes over the credit limit and saves nothing", async () => {
  const productId = await tieredProduct(100);
  const customerId = await customer({ creditLimit: 500, paymentTermsDays: 14 });
  await assert.rejects(
    sell({ customerId, lines: [{ productId, variantId: null, quantity: 12 }], expectedTotal: 1020, paidNow: 400 }),
    (error: Error) => error instanceof TillError && /over the credit limit/.test(error.message),
  );
  assert.equal(await onHand(productId), 100);
  const orders = await query(sql`SELECT 1 FROM orders WHERE wholesale_customer_id = ${customerId}`);
  assert.equal(orders.rowCount, 0);
  const ok = await sell({ customerId, lines: [{ productId, variantId: null, quantity: 12 }], expectedTotal: 1020, paidNow: 520 });
  assert.equal(ok.onAccount, 500);
});

test("cash-only, on-hold and blocked customers", async () => {
  const productId = await tieredProduct();
  const lines = [{ productId, variantId: null, quantity: 10 }];
  const cashOnly = await customer();
  await assert.rejects(sell({ customerId: cashOnly, lines, expectedTotal: 850, paidNow: 800 }), /no credit limit/);
  await sell({ customerId: cashOnly, lines, expectedTotal: 850, paidNow: 850 });

  const held = await customer({ creditLimit: 5000, paymentTermsDays: 30, status: "on_hold" });
  await assert.rejects(sell({ customerId: held, lines, expectedTotal: 850, paidNow: 0 }), /on hold/);
  await sell({ customerId: held, lines, expectedTotal: 850, paidNow: 850 });

  const blocked = await customer({ creditLimit: 5000, paymentTermsDays: 30, status: "blocked" });
  await assert.rejects(sell({ customerId: blocked, lines, expectedTotal: 850, paidNow: 850 }), /blocked/);
});

test("an overdue invoice stops new credit but not a paid sale", async () => {
  const productId = await tieredProduct();
  const customerId = await customer({ creditLimit: 5000, paymentTermsDays: 30 });
  const first = await sell({ customerId, lines: [{ productId, variantId: null, quantity: 10 }], expectedTotal: 850, paidNow: 0 });
  await query(sql`UPDATE orders SET due_date = current_date - 1 WHERE id = ${first.orderId}`);
  const lines = [{ productId, variantId: null, quantity: 10 }];
  await assert.rejects(sell({ customerId, lines, expectedTotal: 850, paidNow: 100 }), /overdue/);
  const paid = await sell({ customerId, lines, expectedTotal: 850, paidNow: 850 });
  assert.equal(paid.onAccount, 0);
});

test("money already on the account pays the new invoice", async () => {
  const productId = await tieredProduct();
  const customerId = await customer();
  await recordCustomerPayment({ customerId, amount: 1000, method: "cash", idempotencyKey: randomUUID() }, staffId);
  const sale = await sell({ customerId, lines: [{ productId, variantId: null, quantity: 10 }], expectedTotal: 850, paidNow: 0 });
  const status = (await query<{ payment_status: string; amount_paid: string }>(sql`
    SELECT payment_status, amount_paid::text FROM orders WHERE id = ${sale.orderId}
  `)).rows[0];
  assert.deepEqual(status, { payment_status: "paid", amount_paid: "850.00" });
  assert.equal((await getWholesaleCustomer(customerId))?.unappliedCredit, 150);
});

test("under the wholesale minimum the shelf price applies", async () => {
  const productId = await tieredProduct();
  const customerId = await customer();
  await assert.rejects(
    sell({ customerId, lines: [{ productId, variantId: null, quantity: 5 }], expectedTotal: 425, paidNow: 425 }),
    /total is now GH₵500.00/,
  );
  const sale = await sell({ customerId, lines: [{ productId, variantId: null, quantity: 5 }], expectedTotal: 500, paidNow: 500 });
  assert.equal(sale.savings, 0);
});

test("pressing complete twice saves one invoice, and invoices cannot be refunded from the order page", async () => {
  const productId = await tieredProduct();
  const customerId = await customer();
  const key = randomUUID();
  const lines = [{ productId, variantId: null, quantity: 10 }];
  const one = await sell({ customerId, lines, expectedTotal: 850, paidNow: 850, idempotencyKey: key });
  const two = await sell({ customerId, lines, expectedTotal: 850, paidNow: 850, idempotencyKey: key });
  assert.equal(two.duplicate, true);
  assert.equal(two.invoiceNumber, one.invoiceNumber);
  assert.equal(await onHand(productId), 190);
  await assert.rejects(
    transitionOrder({ orderId: one.orderId, toStatus: "refunded", actorUserId: staffId }),
    /cannot be refunded or cancelled here/,
  );
});

test("pickup and delivery go to the pack desk, and stock is taken once at the till", async () => {
  const productId = await tieredProduct(80);
  const customerId = await customer({ creditLimit: 5000, paymentTermsDays: 14 });
  const pickup = await sell({
    customerId,
    lines: [{ productId, variantId: null, quantity: 10 }],
    expectedTotal: 850,
    paidNow: 0,
    fulfilment: "pickup",
    pickupNote: "Kofi collects",
  });
  assert.equal(pickup.fulfilment, "pickup");
  assert.equal(await onHand(productId), 70);
  const pickupOrder = (
    await query<{ status: string; delivery_method: string; delivery_instructions: string }>(sql`
      SELECT status, delivery_method, delivery_instructions FROM orders WHERE id = ${pickup.orderId}
    `)
  ).rows[0];
  assert.deepEqual(pickupOrder, { status: "paid", delivery_method: "collection", delivery_instructions: "Kofi collects" });
  assert.equal((await listOrders({ packDesk: true })).some((order) => order.id === pickup.orderId), true);
  const moves = await query(sql`SELECT source FROM inventory_movements WHERE order_id = ${pickup.orderId}`);
  assert.equal(moves.rowCount, 1);

  await assert.rejects(
    sell({
      customerId,
      lines: [{ productId, variantId: null, quantity: 10 }],
      expectedTotal: 850,
      paidNow: 850,
      fulfilment: "delivery",
      delivery: { recipientName: "Ama" },
    }),
    /phone number/,
  );
  const delivery = await sell({
    customerId,
    lines: [{ productId, variantId: null, quantity: 10 }],
    expectedTotal: 870,
    paidNow: 200,
    method: "momo",
    reference: "DL-123456",
    fulfilment: "delivery",
    delivery: {
      recipientName: "Ama Boateng",
      recipientPhone: "0244000000",
      addressLine1: "12 Ring Road",
      city: "Accra",
      fee: 20,
      requestedDate: "2026-12-02",
    },
  });
  assert.equal(delivery.total, 870);
  assert.equal(delivery.onAccount, 670);
  assert.equal(delivery.fulfilment, "delivery");
  assert.equal(await onHand(productId), 60);
  const saved = (
    await query<{ status: string; shipping_amount: string; recipient_name: string; requested_delivery_on: string }>(sql`
      SELECT status, shipping_amount::text, recipient_name, requested_delivery_on::text
        FROM orders WHERE id = ${delivery.orderId}
    `)
  ).rows[0];
  assert.equal(saved.status, "paid");
  assert.equal(saved.shipping_amount, "20.00");
  assert.equal(saved.recipient_name, "Ama Boateng");
  assert.equal(saved.requested_delivery_on, "2026-12-02");
  assert.equal((await listOrders({ packDesk: true })).some((order) => order.id === delivery.orderId), true);

  const taken = await sell({
    customerId,
    lines: [{ productId, variantId: null, quantity: 10 }],
    expectedTotal: 850,
    paidNow: 850,
  });
  assert.equal(taken.fulfilment, "take_now");
  assert.equal((await listOrders({ packDesk: true })).some((order) => order.id === taken.orderId), false);
});
