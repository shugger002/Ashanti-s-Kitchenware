import { isDemoListing } from "@/lib/listing";
import { parseMoney } from "@/lib/money";
import {
  priceBasket,
  PricingError,
  type BasketLine,
  type PricedBasket,
  type PricingProduct,
} from "@/lib/wholesale-pricing";
import { query, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";

type Reader = Pick<Db, "query">;

/** Reads live prices and active tiers for these products. Hidden, archived and demo listings are left out. */
export async function loadPricingCatalog(db: Reader, productIds: string[]): Promise<Map<string, PricingProduct>> {
  const ids = [...new Set(productIds)];
  const catalog = new Map<string, PricingProduct>();
  if (ids.length === 0) return catalog;

  const products = await db.query<{
    id: string;
    name: string;
    sku: string;
    slug: string;
    price: string;
    sale_price: string | null;
    cost_price: string | null;
    wholesale_enabled: boolean;
    wholesale_min_qty: number | null;
    unit_label: string;
  }>(sql`
    SELECT id, name, sku, slug, price::text, sale_price::text, cost_price::text,
           wholesale_enabled, wholesale_min_qty, unit_label
      FROM products
     WHERE id = ANY(${ids}::uuid[]) AND is_active = TRUE AND archived_at IS NULL
  `);
  const variants = await db.query<{
    id: string;
    product_id: string;
    name: string;
    sku: string;
    price_override: string | null;
  }>(sql`
    SELECT id, product_id, name, sku, price_override::text
      FROM product_variants
     WHERE product_id = ANY(${ids}::uuid[]) AND is_active = TRUE
  `);
  const tiers = await db.query<{
    id: string;
    product_id: string;
    min_qty: number;
    max_qty: number | null;
    unit_price: string;
  }>(sql`
    SELECT id, product_id, min_qty, max_qty, unit_price::text
      FROM wholesale_price_tiers
     WHERE product_id = ANY(${ids}::uuid[]) AND is_active = TRUE
     ORDER BY min_qty
  `);

  for (const row of products.rows) {
    if (isDemoListing(row.sku, row.slug)) continue;
    catalog.set(row.id, {
      productId: row.id,
      name: row.name,
      sku: row.sku,
      price: parseMoney(row.price),
      salePrice: row.sale_price == null ? null : parseMoney(row.sale_price),
      costPrice: row.cost_price == null ? null : parseMoney(row.cost_price),
      wholesaleEnabled: row.wholesale_enabled,
      wholesaleMinQty: row.wholesale_min_qty,
      unitLabel: row.unit_label,
      tiers: [],
      variants: {},
    });
  }
  for (const row of variants.rows) {
    const product = catalog.get(row.product_id);
    if (product) {
      product.variants[row.id] = {
        name: row.name,
        sku: row.sku,
        priceOverride: row.price_override == null ? null : parseMoney(row.price_override),
      };
    }
  }
  for (const row of tiers.rows) {
    catalog.get(row.product_id)?.tiers.push({
      id: row.id,
      minQty: row.min_qty,
      maxQty: row.max_qty,
      unitPrice: parseMoney(row.unit_price),
    });
  }
  return catalog;
}

/** The authoritative price for a basket, read from the database. Browser prices are never used. */
export async function quoteBasket(
  mode: "retail" | "wholesale",
  lines: BasketLine[],
  db: Reader = { query },
): Promise<PricedBasket> {
  if (lines.length === 0) throw new PricingError("The basket is empty.");
  const catalog = await loadPricingCatalog(db, lines.map((line) => line.productId));
  return priceBasket(mode, lines, catalog);
}
