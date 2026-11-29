import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query, withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Schema tests only run against a local database.");
}

const tag = `schema-${Date.now()}`;
let productId = "";
let staffA = "";
let staffB = "";

/** Runs a statement and rolls it back, returning the Postgres error code if it was refused. */
async function refusedWith(run: (db: Parameters<Parameters<typeof withTransaction>[0]>[0]) => Promise<unknown>) {
  try {
    await withTransaction(async (db) => {
      await run(db);
      throw new Error("__accepted__");
    });
  } catch (error) {
    if (error instanceof Error && error.message === "__accepted__") return null;
    return (error as { code?: string }).code ?? "error";
  }
  return null;
}

before(async () => {
  const product = await query<{ id: string }>(sql`
    INSERT INTO products (name, slug, sku, price, is_active) VALUES ('Schema pot', ${tag}, ${tag}, 100, TRUE) RETURNING id
  `);
  productId = product.rows[0].id;
  const users = await query<{ id: string }>(sql`
    INSERT INTO users (email, password_hash, full_name)
    VALUES (${`${tag}-a@test.local`}, 'x', 'Schema A'), (${`${tag}-b@test.local`}, 'x', 'Schema B')
    RETURNING id
  `);
  [staffA, staffB] = users.rows.map((row) => row.id);
});

after(async () => {
  await query(sql`DELETE FROM wholesale_price_tiers WHERE product_id = ${productId}`);
  await query(sql`DELETE FROM products WHERE id = ${productId}`);
  await query(sql`DELETE FROM users WHERE id = ANY(${[staffA, staffB]}::uuid[])`);
  await getPool().end();
});

test("wholesale tiers for one product cannot overlap", async () => {
  await query(sql`
    INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price)
    VALUES (${productId}, 12, 23, 90), (${productId}, 24, NULL, 80)
  `);
  const overlap = await refusedWith((db) =>
    db.query(sql`INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price) VALUES (${productId}, 20, 30, 85)`),
  );
  assert.equal(overlap, "23P01");
  const inactive = await refusedWith((db) =>
    db.query(sql`
      INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price, is_active)
      VALUES (${productId}, 20, 30, 85, FALSE)
    `),
  );
  assert.equal(inactive, null, "retired tiers may overlap live ones");
});

test("a tier's maximum cannot be below its minimum", async () => {
  const code = await refusedWith((db) =>
    db.query(sql`INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price) VALUES (${productId}, 50, 40, 70)`),
  );
  assert.equal(code, "23514");
});

test("nobody approves their own request", async () => {
  const code = await refusedWith((db) =>
    db.query(sql`
      INSERT INTO approvals (kind, requested_by, approved_by, reason)
      VALUES ('price_override', ${staffA}, ${staffA}, 'Bulk buyer')
    `),
  );
  assert.equal(code, "23514");
  const ok = await refusedWith((db) =>
    db.query(sql`
      INSERT INTO approvals (kind, requested_by, approved_by, reason)
      VALUES ('price_override', ${staffA}, ${staffB}, 'Bulk buyer')
    `),
  );
  assert.equal(ok, null);
});

test("a cashier has at most one open shift", async () => {
  const code = await refusedWith(async (db) => {
    await db.query(sql`INSERT INTO shifts (cashier_user_id, opening_float) VALUES (${staffA}, 200)`);
    await db.query(sql`INSERT INTO shifts (cashier_user_id, opening_float) VALUES (${staffA}, 100)`);
  });
  assert.equal(code, "23505");
});

test("a shift cannot close without a cash count", async () => {
  const code = await refusedWith(async (db) => {
    const shift = await db.query<{ id: string }>(
      sql`INSERT INTO shifts (cashier_user_id, opening_float) VALUES (${staffA}, 200) RETURNING id`,
    );
    await db.query(sql`UPDATE shifts SET status = 'closed', closed_at = now() WHERE id = ${shift.rows[0].id}`);
  });
  assert.equal(code, "23514");
});

function insertOrder(db: Parameters<Parameters<typeof withTransaction>[0]>[0], fields: { channel: string; amountPaid?: number }) {
  const id = randomUUID();
  return db.query(sql`
    INSERT INTO orders (id, public_ref, full_name, phone, delivery_method, status, payment_status,
                        subtotal, total, idempotency_key, channel, amount_paid)
    VALUES (${id}, ${`AK-SCHEMA-${id.slice(0, 8)}`}, 'Walk-in', '', 'collection', 'paid', 'paid',
            100, 100, ${`${tag}-${id}`}, ${fields.channel}, ${fields.amountPaid ?? 0})
  `);
}

test("a wholesale sale must name its wholesale customer", async () => {
  assert.equal(await refusedWith((db) => insertOrder(db, { channel: "pos_wholesale" })), "23514");
  assert.equal(await refusedWith((db) => insertOrder(db, { channel: "pos_retail" })), null);
});

test("an order cannot record more paid than its total", async () => {
  assert.equal(await refusedWith((db) => insertOrder(db, { channel: "pos_retail", amountPaid: 150 })), "23514");
});

test("a payment must belong to an order or a wholesale customer", async () => {
  const code = await refusedWith((db) =>
    db.query(sql`INSERT INTO payments (provider, amount, status, method) VALUES ('pos', 50, 'successful', 'cash')`),
  );
  assert.equal(code, "23514");
});

test("unknown sales channels are refused", async () => {
  assert.equal(await refusedWith((db) => insertOrder(db, { channel: "instagram" })), "23514");
});
