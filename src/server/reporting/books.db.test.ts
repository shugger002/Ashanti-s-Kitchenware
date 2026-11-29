import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { booksReport } from "@/server/reporting/books";
import { createWholesaleSale } from "@/server/pos/wholesale-sale";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";
import { createWholesaleCustomer, updateCreditTerms } from "@/server/wholesale/customers";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Books tests only run against a local database.");
}

const tag = `books-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
const productIds: string[] = [];
const customerIds: string[] = [];
const orderIds: string[] = [];

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
});

after(async () => {
  if (orderIds.length > 0) {
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${[...orderIds, ...customerIds]}::text[])`);
    await query(sql`DELETE FROM payments WHERE order_id = ANY(${orderIds}::uuid[])`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orderIds}::uuid[])`);
  }
  if (customerIds.length > 0) await query(sql`DELETE FROM wholesale_customers WHERE id = ANY(${customerIds}::uuid[])`);
  if (productIds.length > 0) await query(sql`DELETE FROM products WHERE id = ANY(${productIds}::uuid[])`);
  await dropTestShift(shift);
  await getPool().end();
});

test("a part-paid wholesale bill is invoiced, only the cash is collected, and a past due date is overdue", async () => {
  const sku = `${tag}-1`;
  const productId = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price, wholesale_enabled, wholesale_min_qty)
      VALUES ('Books pot', ${sku}, ${sku}, 100, TRUE, 25, TRUE, 10)
      RETURNING id
    `)
  ).rows[0].id;
  productIds.push(productId);
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${productId}, 40)`);
  await query(sql`INSERT INTO wholesale_price_tiers (product_id, min_qty, unit_price) VALUES (${productId}, 10, 40)`);
  const customerId = await createWholesaleCustomer(
    { businessName: `Books buyer ${tag}`, contactName: "Ama", phone: `055${String(Date.now()).slice(-7)}` },
    staffId,
  );
  customerIds.push(customerId);
  await updateCreditTerms(customerId, { status: "active", creditLimit: 5000, paymentTermsDays: 0, reason: "Books test" }, staffId);
  const sale = await createWholesaleSale(
    {
      customerId,
      lines: [{ productId, variantId: null, quantity: 10 }],
      paidNow: 100,
      method: "cash",
      idempotencyKey: randomUUID(),
      expectedTotal: 400,
      fulfilment: "pickup",
    },
    staffId,
  );
  orderIds.push(sale.orderId);
  await query(sql`UPDATE orders SET due_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date - 10 WHERE id = ${sale.orderId}`);

  const books = await booksReport("today");
  const wholesale = books.channels.find((row) => row.channel === "pos_wholesale");
  assert.ok(wholesale);
  assert.ok(wholesale.invoiced >= 400);
  assert.ok(wholesale.collected >= 100);
  assert.ok(wholesale.owed >= 300);
  assert.ok(books.aging.d30 >= 300);
  assert.ok(books.profit);
  assert.ok(books.profit.covered >= 1);
  assert.equal(books.fulfilment.pickupWaiting >= 1, true);
  assert.ok(books.cashiers.some((row) => row.owed >= 300));
  assert.ok(books.wholesaleCustomers.some((row) => row.id === customerId && row.owed >= 300));
});
