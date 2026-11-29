import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query, withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { lockAndReserve, lockStockForLines } from "@/server/inventory/service";
import { markOrderPaid } from "@/server/checkout/service";
import { createTillSale } from "@/server/pos/sale";
import { createWholesaleSale } from "@/server/pos/wholesale-sale";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";
import { createWholesaleCustomer, getWholesaleCustomer, recordCustomerPayment, updateCreditTerms } from "@/server/wholesale/customers";
import { listOrders } from "@/server/orders/service";
import { booksReport } from "@/server/reporting/books";
import { listAuditLogs } from "@/server/reporting/service";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Acceptance tests only run against a local database.");
}
for (const key of ["SMTP_HOST", "SMTP_FROM", "RESEND_API_KEY", "MOOLRE_API_USER", "MOOLRE_API_PUBKEY", "MOOLRE_ACCOUNT_NUMBER"]) {
  delete process.env[key];
}

const tag = `accept-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
const productIds: string[] = [];
const customerIds: string[] = [];
const orderIds: string[] = [];
let payEventId = "";

async function product(opts: {
  name: string;
  price: number;
  onHand: number;
  tiers: { min: number; max: number | null; price: number }[];
}) {
  const sku = `${tag}-${productIds.length}`;
  const id = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price, wholesale_enabled, wholesale_min_qty)
      VALUES (${opts.name}, ${sku}, ${sku}, ${opts.price}, TRUE, 20, TRUE, 10)
      RETURNING id
    `)
  ).rows[0].id;
  productIds.push(id);
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${id}, ${opts.onHand})`);
  for (const tier of opts.tiers) {
    await query(sql`
      INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price)
      VALUES (${id}, ${tier.min}, ${tier.max}, ${tier.price})
    `);
  }
  return id;
}

async function onHand(productId: string) {
  return (await query<{ on_hand: number; reserved: number }>(sql`
    SELECT on_hand, reserved FROM inventory WHERE product_id = ${productId} AND variant_id IS NULL
  `)).rows[0];
}

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
});

after(async () => {
  if (orderIds.length > 0) {
    await query(sql`DELETE FROM notification_sends WHERE split_part(event, ':', 2) = ANY(${orderIds})`);
    await query(sql`DELETE FROM payment_events WHERE provider = 'test' AND provider_event_id = ${payEventId}`);
    await query(sql`DELETE FROM payments WHERE order_id = ANY(${orderIds}::uuid[]) OR wholesale_customer_id = ANY(${customerIds}::uuid[])`);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${[...orderIds, ...customerIds]}::text[])`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orderIds}::uuid[])`);
  }
  if (customerIds.length > 0) await query(sql`DELETE FROM wholesale_customers WHERE id = ANY(${customerIds}::uuid[])`);
  if (productIds.length > 0) await query(sql`DELETE FROM products WHERE id = ANY(${productIds}::uuid[])`);
  await dropTestShift(shift);
  await getPool().end();
});

test("one stock pile sells on the website, the till and wholesale, and a part-paid invoice stays open", async () => {
  const shared = await product({
    name: `Acceptance pot ${tag}`,
    price: 50,
    onHand: 100,
    tiers: [
      { min: 10, max: 19, price: 40 },
      { min: 20, max: null, price: 30 },
    ],
  });
  const invoiceGoods = await product({
    name: `Acceptance basin ${tag}`,
    price: 120,
    onHand: 40,
    tiers: [{ min: 10, max: null, price: 100 }],
  });

  const webTotal = 250;
  const webId = randomUUID();
  const webRef = `AK-ACCEPT-${randomUUID().slice(0, 8).toUpperCase()}`;
  payEventId = randomUUID();
  await withTransaction(async (db) => {
    await db.query(sql`
      INSERT INTO orders (id, public_ref, full_name, phone, delivery_method, status, payment_status,
                          subtotal, shipping_amount, total, idempotency_key, channel)
      VALUES (${webId}, ${webRef}, 'Website buyer', '0240000001', 'collection', 'pending_payment', 'pending',
              ${webTotal}, 0, ${webTotal}, ${`${tag}-web`}, 'online')
    `);
    await db.query(sql`
      INSERT INTO order_items (order_id, product_id, product_name, sku, unit_price, quantity, line_total)
      VALUES (${webId}, ${shared}, ${`Acceptance pot ${tag}`}, ${`${tag}-0`}, 50, 5, ${webTotal})
    `);
    await db.query(sql`
      INSERT INTO payments (order_id, provider, provider_ref, amount, status)
      VALUES (${webId}, 'test', ${webRef}, ${webTotal}, 'pending')
    `);
    await lockStockForLines(db, [{ productId: shared, variantId: null }]);
    await lockAndReserve(db, { productId: shared, variantId: null, quantity: 5, orderId: webId });
  });
  orderIds.push(webId);
  assert.deepEqual(await onHand(shared), { on_hand: 100, reserved: 5 });
  await markOrderPaid({
    publicRef: webRef,
    providerRef: webRef,
    providerEventId: payEventId,
    provider: "test",
    amountGhs: webTotal,
    payload: {},
  });
  assert.deepEqual(await onHand(shared), { on_hand: 95, reserved: 0 });

  const till = await createTillSale(
    {
      lines: [{ productId: shared, variantId: null, quantity: 2 }],
      expectedTotal: 100,
      method: "cash",
      amountTendered: 100,
      idempotencyKey: randomUUID(),
    },
    staffId,
  );
  orderIds.push(till.orderId);
  assert.equal(till.total, 100);
  assert.equal((await onHand(shared)).on_hand, 93);

  const buyer = await createWholesaleCustomer(
    { businessName: `Acceptance buyer ${tag}`, contactName: "Ama", phone: `024${String(Date.now()).slice(-7)}` },
    staffId,
  );
  customerIds.push(buyer);
  await updateCreditTerms(buyer, { status: "active", creditLimit: 5000, paymentTermsDays: 30, reason: "Acceptance terms" }, staffId);

  const bulk = await createWholesaleSale(
    {
      customerId: buyer,
      lines: [{ productId: shared, variantId: null, quantity: 20 }],
      expectedTotal: 600,
      paidNow: 600,
      method: "cash",
      amountTendered: 600,
      idempotencyKey: randomUUID(),
      fulfilment: "take_now",
    },
    staffId,
  );
  orderIds.push(bulk.orderId);
  assert.equal(bulk.total, 600);
  assert.equal(bulk.onAccount, 0);
  const tier = (
    await query<{ unit_price: string; pricing_source: string }>(sql`
      SELECT unit_price::text, pricing_source FROM order_items WHERE order_id = ${bulk.orderId}
    `)
  ).rows[0];
  assert.deepEqual(tier, { unit_price: "30.00", pricing_source: "wholesale_tier" });
  assert.deepEqual(await onHand(shared), { on_hand: 73, reserved: 0 });

  const moves = await query<{ source: string; delta_on_hand: number }>(sql`
    SELECT source, delta_on_hand FROM inventory_movements
     WHERE inventory_id = (SELECT id FROM inventory WHERE product_id = ${shared} AND variant_id IS NULL)
     ORDER BY created_at, id
  `);
  assert.deepEqual(moves.rows, [
    { source: "reservation", delta_on_hand: 0 },
    { source: "sale", delta_on_hand: -5 },
    { source: "pos_sale", delta_on_hand: -2 },
    { source: "wholesale_sale", delta_on_hand: -20 },
  ]);

  const invoice = await createWholesaleSale(
    {
      customerId: buyer,
      lines: [{ productId: invoiceGoods, variantId: null, quantity: 25 }],
      expectedTotal: 2500,
      paidNow: 1000,
      method: "cash",
      amountTendered: 1000,
      idempotencyKey: randomUUID(),
      fulfilment: "delivery",
      delivery: {
        recipientName: "Ama Mensah",
        recipientPhone: "0241234567",
        addressLine1: "12 Spintex Road",
        city: "Accra",
        fee: 0,
      },
    },
    staffId,
  );
  orderIds.push(invoice.orderId);
  assert.equal(invoice.total, 2500);
  assert.equal(invoice.onAccount, 1500);
  assert.equal(invoice.fulfilment, "delivery");
  assert.equal((await getWholesaleCustomer(buyer))?.owed, 1500);
  assert.equal((await onHand(invoiceGoods)).on_hand, 15);

  const later = await recordCustomerPayment({ customerId: buyer, amount: 500, method: "cash", idempotencyKey: randomUUID() }, staffId);
  assert.equal(later.allocated, 500);
  const account = await getWholesaleCustomer(buyer);
  assert.equal(account?.owed, 1000);
  const open = account?.invoices.find((row) => row.orderId === invoice.orderId);
  assert.equal(open?.paymentStatus, "partially_paid");
  assert.equal(open?.amountPaid, 1500);

  const packed = (await listOrders({ packDesk: true })).find((row) => row.id === invoice.orderId);
  assert.equal(packed?.channel, "pos_wholesale");
  assert.equal(packed?.status, "paid");
  assert.equal(packed?.deliveryMethod, "delivery");

  const books = await booksReport("today");
  const channel = Object.fromEntries(books.channels.map((row) => [row.channel, row]));
  assert.ok(channel.online.invoiced >= 250);
  assert.ok(channel.online.collected >= 250);
  assert.ok(channel.pos_retail.invoiced >= 100);
  assert.ok(channel.pos_retail.collected >= 100);
  assert.ok(channel.pos_wholesale.invoiced >= 3100);
  assert.ok(channel.pos_wholesale.collected >= 2100);
  assert.ok(channel.pos_wholesale.owed >= 1000);
  assert.ok(books.takenTotal >= 250 + 100 + 600 + 1000 + 500);
  assert.ok(books.aging.current + books.aging.d30 + books.aging.d60 + books.aging.d61 >= 1000);
  assert.ok(books.cashiers.some((row) => row.owed >= 1000));
  assert.ok(books.wholesaleCustomers.some((row) => row.id === buyer && row.owed >= 1000));
  assert.ok(books.fulfilment.deliveryWaiting >= 1);
  assert.ok(books.profit && books.profit.covered >= 1);

  const activity = await listAuditLogs();
  const actions = new Set(activity.filter((row) => orderIds.includes(row.entity_id ?? "")).map((row) => row.action));
  assert.ok(actions.has("pos.sale"));
  assert.ok(actions.has("pos.wholesale_sale"));
});
