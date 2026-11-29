import { parseMoney } from "@/lib/money";
import { validateTiers, type TierDraft } from "@/lib/wholesale-pricing";
import { query, withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";
import { isUuid } from "@/lib/utils";

export type WholesaleSettings = {
  productId: string;
  retailPrice: number;
  salePrice: number | null;
  costPrice: number | null;
  wholesaleEnabled: boolean;
  wholesaleMinQty: number | null;
  unitLabel: string;
  tiers: { id: string; minQty: number; maxQty: number | null; unitPrice: number; isActive: boolean }[];
};

export async function getWholesaleSettings(productId: string): Promise<WholesaleSettings | null> {
  if (!isUuid(productId)) return null;
  const product = await query<{
    id: string;
    price: string;
    sale_price: string | null;
    cost_price: string | null;
    wholesale_enabled: boolean;
    wholesale_min_qty: number | null;
    unit_label: string;
  }>(sql`
    SELECT id, price::text, sale_price::text, cost_price::text, wholesale_enabled, wholesale_min_qty, unit_label
      FROM products WHERE id = ${productId}
  `);
  const row = product.rows[0];
  if (!row) return null;
  const tiers = await query<{ id: string; min_qty: number; max_qty: number | null; unit_price: string }>(sql`
    SELECT id, min_qty, max_qty, unit_price::text
      FROM wholesale_price_tiers
     WHERE product_id = ${productId} AND is_active = TRUE
     ORDER BY min_qty
  `);
  return {
    productId: row.id,
    retailPrice: parseMoney(row.price),
    salePrice: row.sale_price == null ? null : parseMoney(row.sale_price),
    costPrice: row.cost_price == null ? null : parseMoney(row.cost_price),
    wholesaleEnabled: row.wholesale_enabled,
    wholesaleMinQty: row.wholesale_min_qty,
    unitLabel: row.unit_label,
    tiers: tiers.rows.map((tier) => ({
      id: tier.id,
      minQty: tier.min_qty,
      maxQty: tier.max_qty,
      unitPrice: parseMoney(tier.unit_price),
      isActive: true,
    })),
  };
}

export class TierValidationError extends Error {}

/**
 * Saves wholesale settings and tiers. A tier whose numbers change is retired and replaced, so the
 * tier an old invoice points at always shows what was charged.
 */
export async function saveWholesaleSettings(
  input: {
    productId: string;
    costPrice: number | null;
    wholesaleEnabled: boolean;
    wholesaleMinQty: number | null;
    unitLabel: string;
    tiers: TierDraft[];
  },
  actorUserId: string,
): Promise<void> {
  const problem = validateTiers(input.tiers);
  if (problem) throw new TierValidationError(problem);
  if (input.costPrice != null && (!Number.isFinite(input.costPrice) || input.costPrice < 0)) {
    throw new TierValidationError("Cost price cannot be negative.");
  }
  if (input.wholesaleMinQty != null && (!Number.isInteger(input.wholesaleMinQty) || input.wholesaleMinQty < 1)) {
    throw new TierValidationError("The wholesale minimum must be a whole number of 1 or more.");
  }
  if (input.wholesaleEnabled && !input.tiers.some((tier) => tier.isActive)) {
    throw new TierValidationError("Add at least one tier before turning wholesale on.");
  }
  const unitLabel = input.unitLabel.trim().toLowerCase() || "piece";
  if (unitLabel.length > 30) throw new TierValidationError("Keep the unit name under 30 letters.");

  await withTransaction(async (db) => {
    const product = await db.query<{ id: string }>(
      sql`SELECT id FROM products WHERE id = ${input.productId} FOR UPDATE`,
    );
    if (!product.rows[0]) throw new TierValidationError("Product not found.");

    const current = await db.query<{ id: string; min_qty: number; max_qty: number | null; unit_price: string }>(sql`
      SELECT id, min_qty, max_qty, unit_price::text FROM wholesale_price_tiers
       WHERE product_id = ${input.productId} AND is_active = TRUE
    `);
    const keep = new Set<string>();
    const toInsert: TierDraft[] = [];
    for (const draft of input.tiers.filter((tier) => tier.isActive)) {
      const match = current.rows.find(
        (row) =>
          row.id === draft.id &&
          row.min_qty === draft.minQty &&
          row.max_qty === draft.maxQty &&
          parseMoney(row.unit_price) === parseMoney(draft.unitPrice),
      );
      if (match) keep.add(match.id);
      else toInsert.push(draft);
    }
    const retired = current.rows.filter((row) => !keep.has(row.id)).map((row) => row.id);
    if (retired.length > 0) {
      await db.query(sql`
        UPDATE wholesale_price_tiers SET is_active = FALSE, updated_at = now()
         WHERE id = ANY(${retired}::uuid[])
      `);
    }
    for (const tier of toInsert) {
      await db.query(sql`
        INSERT INTO wholesale_price_tiers (product_id, min_qty, max_qty, unit_price, created_by)
        VALUES (${input.productId}, ${tier.minQty}, ${tier.maxQty}, ${parseMoney(tier.unitPrice)}, ${actorUserId})
      `);
    }
    await db.query(sql`
      UPDATE products
         SET cost_price = ${input.costPrice == null ? null : parseMoney(input.costPrice)},
             wholesale_enabled = ${input.wholesaleEnabled},
             wholesale_min_qty = ${input.wholesaleMinQty},
             unit_label = ${unitLabel},
             updated_at = now()
       WHERE id = ${input.productId}
    `);
    await writeAuditLog(
      {
        actorUserId,
        action: "product.wholesale",
        entityType: "product",
        entityId: input.productId,
        metadata: {
          wholesaleEnabled: input.wholesaleEnabled,
          wholesaleMinQty: input.wholesaleMinQty,
          tiersRetired: retired.length,
          tiersAdded: toInsert.length,
        },
      },
      db,
    );
  });
}
