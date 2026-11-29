import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { createTillSale } from "@/server/pos/sale";
import { createWholesaleSale } from "@/server/pos/wholesale-sale";
import { createWholesaleCustomer, updateCreditTerms } from "@/server/wholesale/customers";
import { ensureReceiptToken, getReceiptByToken, getReceiptForStaff } from "@/server/receipts/service";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Receipt tests only run against a local database.");
}

const tag = `rcpt-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
let productId = "";
const orderIds: string[] = [];
let customerId = "";

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
  productId = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price, wholesale_enabled, wholesale_min_qty)
      VALUES ('Receipt test kettle', ${tag}, ${tag}, 100, TRUE, 60, TRUE, 10)
      RETURNING id
    `)
  ).rows[0].id;
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${productId}, 100)`);
  await query(sql`INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price) VALUES (${productId}, 10, NULL, 85)`);
  customerId = await createWholesaleCustomer(
    { businessName: `Receipt Traders ${tag}`, contactName: "Esi", phone: "0244123456" },
    staffId,
  );
  await updateCreditTerms(customerId, { status: "active", creditLimit: 5000, paymentTermsDays: 30, reason: "Test" }, staffId);
});

after(async () => {
  const all = (
    await query<{ id: string }>(sql`
      SELECT id FROM orders WHERE id = ANY(${orderIds}::uuid[]) OR wholesale_customer_id = ${customerId}
    `)
  ).rows.map((row) => row.id);
  await query(sql`DELETE FROM payments WHERE order_id = ANY(${all}::uuid[]) OR wholesale_customer_id = ${customerId}`);
  await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${[...all, customerId]}::text[])`);
  await query(sql`DELETE FROM orders WHERE id = ANY(${all}::uuid[])`);
  await query(sql`DELETE FROM wholesale_customers WHERE id = ${customerId}`);
  await query(sql`DELETE FROM products WHERE id = ${productId}`);
  await dropTestShift(shift);
  await getPool().end();
});

test("a till receipt link shows the sale but hides the phone and payment reference", async () => {
  const sale = await createTillSale(
    {
      lines: [{ productId, variantId: null, quantity: 2 }],
      method: "momo",
      reference: "MP-99887766",
      customerName: "Akua",
      customerPhone: "0551234567",
      idempotencyKey: randomUUID(),
      expectedTotal: 200,
    },
    staffId,
  );
  orderIds.push(sale.orderId);
  const shared = await getReceiptByToken(sale.receiptToken);
  assert.ok(shared);
  assert.equal(shared.kind, "receipt");
  assert.equal(shared.total, 200);
  assert.equal(shared.lines[0].quantity, 2);
  assert.equal(shared.customer.phone, "••• ••• 567");
  assert.equal(shared.payments[0].reference, "…7766");
  assert.equal(shared.payments[0].label, "Mobile money");
  assert.equal(shared.token, null);

  const staff = await getReceiptForStaff(sale.orderId);
  assert.equal(staff?.customer.phone?.replace(/\D/g, "").slice(-9), "551234567");
  assert.equal(staff?.payments[0].reference, "MP-99887766");
  assert.equal(staff?.token, sale.receiptToken);
});

test("cash receipts show the cash given and the change", async () => {
  const sale = await createTillSale(
    { lines: [{ productId, variantId: null, quantity: 1 }], method: "cash", amountTendered: 120, idempotencyKey: randomUUID(), expectedTotal: 100 },
    staffId,
  );
  orderIds.push(sale.orderId);
  const doc = await getReceiptByToken(sale.receiptToken);
  assert.equal(doc?.payments[0].tendered, 120);
  assert.equal(doc?.payments[0].change, 20);
});

test("a wholesale invoice shows tier prices, the saving, what is paid and the balance due", async () => {
  const sale = await createWholesaleSale(
    {
      customerId,
      lines: [{ productId, variantId: null, quantity: 10 }],
      paidNow: 300,
      method: "cash",
      amountTendered: 300,
      idempotencyKey: randomUUID(),
      expectedTotal: 850,
    },
    staffId,
  );
  const doc = await getReceiptByToken(sale.receiptToken);
  assert.ok(doc);
  assert.equal(doc.kind, "invoice");
  assert.equal(doc.invoiceNumber, sale.invoiceNumber);
  assert.equal(doc.customer.businessName, `Receipt Traders ${tag}`);
  assert.equal(doc.customer.phone, "••• ••• 456");
  assert.equal(doc.lines[0].wholesale, true);
  assert.equal(doc.savings, 150);
  assert.equal(doc.amountPaid, 300);
  assert.equal(doc.balance, 550);
  assert.equal(doc.dueDate, sale.dueDate);
  assert.deepEqual(
    doc.payments.map((p) => p.amount),
    [300],
  );
});

test("unknown or malformed links find nothing", async () => {
  assert.equal(await getReceiptByToken("nope"), null);
  assert.equal(await getReceiptByToken("a".repeat(24)), null);
  assert.equal(await getReceiptForStaff("not-a-uuid"), null);
});

test("an online order gets a share link only once it is paid, and keeps the same link", async () => {
  const ref = `AK-${tag}`;
  const orderId = (
    await query<{ id: string }>(sql`
      INSERT INTO orders (public_ref, full_name, phone, delivery_method, status, payment_status, subtotal, total, idempotency_key)
      VALUES (${ref}, 'Online Buyer', '0201234567', 'collection', 'pending_payment', 'unpaid', 100, 100, ${`${tag}-online`})
      RETURNING id
    `)
  ).rows[0].id;
  orderIds.push(orderId);
  await assert.rejects(ensureReceiptToken(orderId, staffId), /once the order is paid/);
  const unpaid = await getReceiptForStaff(orderId);
  assert.equal(unpaid?.paymentStatus, "unpaid");
  assert.equal(unpaid?.token, null);

  await query(sql`UPDATE orders SET payment_status = 'paid', status = 'paid', amount_paid = total WHERE id = ${orderId}`);
  const first = await ensureReceiptToken(orderId, staffId);
  const second = await ensureReceiptToken(orderId, staffId);
  assert.equal(first, second);
  assert.equal((await getReceiptByToken(first))?.publicRef, ref);
});
