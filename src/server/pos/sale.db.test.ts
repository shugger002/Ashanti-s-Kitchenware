import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { createTillSale, TillError, type TillSaleInput } from "@/server/pos/sale";
import { loadTillCatalog } from "@/server/pos/catalog";
import { transitionOrder } from "@/server/orders/service";
import { dropTestShift, ensureTestShift } from "@/server/pos/test-shift";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Till tests only run against a local database.");
}

const tag = `till-${Date.now()}`;
let staffId = "";
let shift: { id: string; created: boolean } | null = null;
const productIds: string[] = [];

async function newProduct(opts: { price?: number; salePrice?: number | null; onHand?: number; reserved?: number } = {}) {
  const sku = `${tag}-${productIds.length}`;
  const id = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, sale_price, is_active, cost_price)
      VALUES (${`Till pot ${productIds.length}`}, ${sku}, ${sku}, ${opts.price ?? 50}, ${opts.salePrice ?? null}, TRUE, 30)
      RETURNING id
    `)
  ).rows[0].id;
  productIds.push(id);
  await query(sql`
    INSERT INTO inventory (product_id, on_hand, reserved) VALUES (${id}, ${opts.onHand ?? 10}, ${opts.reserved ?? 0})
  `);
  return { id, sku };
}

async function newVariantProduct() {
  const { id } = await newProduct({ price: 60, onHand: 0 });
  const variantId = (
    await query<{ id: string }>(sql`
      INSERT INTO product_variants (product_id, sku, name, price_override) VALUES (${id}, ${`${tag}-v-${id.slice(0, 6)}`}, 'Red', 75)
      RETURNING id
    `)
  ).rows[0].id;
  await query(sql`INSERT INTO inventory (product_id, variant_id, on_hand) VALUES (${id}, ${variantId}, 4)`);
  return { id, variantId };
}

async function stock(productId: string, variantId: string | null = null) {
  const row = (
    await query<{ on_hand: number; reserved: number }>(sql`
      SELECT on_hand, reserved FROM inventory
       WHERE product_id = ${productId} AND variant_id IS NOT DISTINCT FROM ${variantId}::uuid
    `)
  ).rows[0];
  return row.on_hand;
}

function sell(input: Partial<TillSaleInput> & Pick<TillSaleInput, "lines" | "expectedTotal">) {
  return createTillSale({ method: "cash", amountTendered: 1000, idempotencyKey: randomUUID(), ...input }, staffId);
}

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  shift = await ensureTestShift(staffId);
});

after(async () => {
  if (productIds.length > 0) {
    const orders = (
      await query<{ order_id: string }>(sql`
        SELECT DISTINCT order_id FROM order_items WHERE product_id = ANY(${productIds}::uuid[])
      `)
    ).rows.map((row) => row.order_id);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${orders}::text[])`);
    await query(sql`DELETE FROM orders WHERE id = ANY(${orders}::uuid[])`);
    await query(sql`DELETE FROM products WHERE id = ANY(${productIds}::uuid[])`);
  }
  await dropTestShift(shift);
  await getPool().end();
});

test("a cash sale is saved as a paid till order and takes stock off once", async () => {
  const { id } = await newProduct({ price: 50, onHand: 10 });
  const sale = await sell({ lines: [{ productId: id, variantId: null, quantity: 3 }], expectedTotal: 150, amountTendered: 200 });
  assert.equal(sale.total, 150);
  assert.equal(sale.change, 50);
  assert.equal(sale.itemCount, 3);
  assert.ok(sale.receiptToken.length >= 20);
  assert.equal(await stock(id), 7);

  const order = (
    await query<{ channel: string; status: string; payment_status: string; amount_paid: string; cashier_user_id: string }>(sql`
      SELECT channel, status, payment_status, amount_paid::text, cashier_user_id FROM orders WHERE id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(order, {
    channel: "pos_retail",
    status: "collected",
    payment_status: "paid",
    amount_paid: "150.00",
    cashier_user_id: staffId,
  });
  const item = (
    await query<{ pricing_source: string; unit_cost: string; retail_unit_price: string }>(sql`
      SELECT pricing_source, unit_cost::text, retail_unit_price::text FROM order_items WHERE order_id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(item, { pricing_source: "retail", unit_cost: "30.00", retail_unit_price: "50.00" });
  const payment = (
    await query<{ method: string; amount_tendered: string; change_given: string; provider_verified: boolean; status: string }>(sql`
      SELECT method, amount_tendered::text, change_given::text, provider_verified, status FROM payments WHERE order_id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(payment, {
    method: "cash",
    amount_tendered: "200.00",
    change_given: "50.00",
    provider_verified: false,
    status: "successful",
  });
  const moves = await query<{ source: string; delta_on_hand: number }>(sql`
    SELECT source, delta_on_hand FROM inventory_movements WHERE order_id = ${sale.orderId}
  `);
  assert.deepEqual(moves.rows, [{ source: "pos_sale", delta_on_hand: -3 }]);
});

test("pressing complete twice saves one sale", async () => {
  const { id } = await newProduct({ onHand: 5 });
  const key = randomUUID();
  const one = await sell({ lines: [{ productId: id, variantId: null, quantity: 2 }], expectedTotal: 100, idempotencyKey: key });
  const two = await sell({ lines: [{ productId: id, variantId: null, quantity: 2 }], expectedTotal: 100, idempotencyKey: key });
  assert.equal(two.duplicate, true);
  assert.equal(two.orderId, one.orderId);
  assert.equal(two.change, one.change);
  assert.equal(await stock(id), 3);
});

test("refuses to sell more than is on the shelf and saves nothing", async () => {
  const { id } = await newProduct({ onHand: 2 });
  await assert.rejects(
    sell({ lines: [{ productId: id, variantId: null, quantity: 3 }], expectedTotal: 150 }),
    (error: Error) => error instanceof TillError && /Till pot .* \(only 2 left\)/.test(error.message),
  );
  assert.equal(await stock(id), 2);
  const orders = await query(sql`SELECT 1 FROM order_items WHERE product_id = ${id}`);
  assert.equal(orders.rowCount, 0);
});

test("stock held for unpaid online orders cannot be sold at the till", async () => {
  const { id } = await newProduct({ onHand: 3, reserved: 2 });
  await assert.rejects(sell({ lines: [{ productId: id, variantId: null, quantity: 2 }], expectedTotal: 100 }), /only 1 left/);
  await sell({ lines: [{ productId: id, variantId: null, quantity: 1 }], expectedTotal: 50 });
  assert.equal(await stock(id), 2);
});

test("prices come from the server: a changed price stops the sale", async () => {
  const { id } = await newProduct({ price: 50, salePrice: 40 });
  await assert.rejects(
    sell({ lines: [{ productId: id, variantId: null, quantity: 1 }], expectedTotal: 50 }),
    /total is now GH₵40.00/,
  );
  const sale = await sell({ lines: [{ productId: id, variantId: null, quantity: 1 }], expectedTotal: 40 });
  assert.equal(sale.total, 40);
});

test("cash must cover the total; mobile money and card need a reference", async () => {
  const { id } = await newProduct();
  const lines = [{ productId: id, variantId: null, quantity: 1 }];
  await assert.rejects(sell({ lines, expectedTotal: 50, amountTendered: 49.99 }), /less than the total/);
  await assert.rejects(sell({ lines, expectedTotal: 50, method: "momo", reference: "" }), /transaction ID/);
  await assert.rejects(sell({ lines, expectedTotal: 50, method: "card" }), /approval code/);
  await assert.rejects(sell({ lines, expectedTotal: 50, method: "cheque" }), /how the customer paid/);
  const sale = await sell({ lines, expectedTotal: 50, method: "momo", reference: "MP2611290001" });
  assert.equal(sale.method, "momo");
  assert.equal(sale.change, 0);
});

test("a colour sells at its own price and from its own stock", async () => {
  const { id, variantId } = await newVariantProduct();
  const sale = await sell({ lines: [{ productId: id, variantId, quantity: 2 }], expectedTotal: 150 });
  assert.equal(sale.total, 150);
  assert.equal(await stock(id, variantId), 2);
  const catalog = await loadTillCatalog();
  const listed = catalog.find((p) => p.productId === id);
  assert.equal(listed?.variants[0].available, 2);
  assert.equal(listed?.costPrice, null, "cost price must not reach the till");
});

test("refunding a till sale puts the stock back once", async () => {
  const { id } = await newProduct({ onHand: 4 });
  const sale = await sell({ lines: [{ productId: id, variantId: null, quantity: 3 }], expectedTotal: 150 });
  assert.equal(await stock(id), 1);
  await transitionOrder({ orderId: sale.orderId, toStatus: "refunded", actorUserId: staffId, note: "Customer returned it" });
  assert.equal(await stock(id), 4);
});

test("two tills selling the last piece at once: only one sale goes through", async () => {
  const { id } = await newProduct({ onHand: 1 });
  const lines = [{ productId: id, variantId: null, quantity: 1 }];
  const results = await Promise.allSettled([sell({ lines, expectedTotal: 50 }), sell({ lines, expectedTotal: 50 })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(await stock(id), 0);
});
