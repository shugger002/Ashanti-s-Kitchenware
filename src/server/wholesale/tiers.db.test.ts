import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { getWholesaleSettings, saveWholesaleSettings, TierValidationError } from "@/server/wholesale/tiers";
import { quoteBasket } from "@/server/wholesale/pricing";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Wholesale tests only run against a local database.");
}

const tag = `tiers-${Date.now()}`;
let productId = "";
let staffId = "";

const base = { costPrice: 70, wholesaleEnabled: true, wholesaleMinQty: null, unitLabel: "piece" };

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
  productId = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active) VALUES ('Tier pot', ${tag}, ${tag}, 120, TRUE) RETURNING id
    `)
  ).rows[0].id;
});

after(async () => {
  await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ${productId}`);
  await query(sql`DELETE FROM products WHERE id = ${productId}`);
  await getPool().end();
});

test("saving tiers turns on wholesale pricing from the database", async () => {
  await saveWholesaleSettings(
    {
      productId,
      ...base,
      tiers: [
        { minQty: 1, maxQty: 4, unitPrice: 120, isActive: true },
        { minQty: 5, maxQty: 9, unitPrice: 110, isActive: true },
        { minQty: 10, maxQty: null, unitPrice: 100, isActive: true },
      ],
    },
    staffId,
  );
  const quote = await quoteBasket("wholesale", [{ productId, variantId: null, quantity: 12 }]);
  assert.equal(quote.lines[0].unitPrice, 100);
  assert.equal(quote.lines[0].unitCost, 70);
  const retail = await quoteBasket("retail", [{ productId, variantId: null, quantity: 12 }]);
  assert.equal(retail.lines[0].unitPrice, 120);
});

test("changing a tier's price retires the old tier instead of editing it", async () => {
  const before = await getWholesaleSettings(productId);
  const top = before!.tiers.find((tier) => tier.minQty === 10)!;
  await saveWholesaleSettings(
    {
      productId,
      ...base,
      tiers: before!.tiers.map((tier) => (tier.id === top.id ? { ...tier, unitPrice: 95 } : tier)),
    },
    staffId,
  );
  const old = await query<{ is_active: boolean; unit_price: string }>(
    sql`SELECT is_active, unit_price::text FROM wholesale_price_tiers WHERE id = ${top.id}`,
  );
  assert.deepEqual(old.rows[0], { is_active: false, unit_price: "100.00" });
  const after = await getWholesaleSettings(productId);
  assert.equal(after!.tiers.length, 3);
  assert.equal(after!.tiers.find((tier) => tier.minQty === 10)!.unitPrice, 95);
  const unchanged = before!.tiers.filter((tier) => tier.id !== top.id).map((tier) => tier.id).sort();
  assert.deepEqual(
    after!.tiers.filter((tier) => tier.minQty !== 10).map((tier) => tier.id).sort(),
    unchanged,
    "untouched tiers keep their ids",
  );
});

test("overlapping tiers are refused with a plain message", async () => {
  await assert.rejects(
    saveWholesaleSettings(
      {
        productId,
        ...base,
        tiers: [
          { minQty: 1, maxQty: 10, unitPrice: 120, isActive: true },
          { minQty: 8, maxQty: null, unitPrice: 100, isActive: true },
        ],
      },
      staffId,
    ),
    TierValidationError,
  );
});

test("wholesale cannot be turned on with no tiers", async () => {
  await assert.rejects(saveWholesaleSettings({ productId, ...base, tiers: [] }, staffId), /at least one tier/);
});

test("hidden products cannot be quoted", async () => {
  await query(sql`UPDATE products SET is_active = FALSE WHERE id = ${productId}`);
  await assert.rejects(quoteBasket("retail", [{ productId, variantId: null, quantity: 1 }]), /no longer for sale/);
  await query(sql`UPDATE products SET is_active = TRUE WHERE id = ${productId}`);
});
