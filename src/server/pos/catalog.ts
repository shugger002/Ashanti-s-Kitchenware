import { isDemoListing } from "@/lib/listing";
import { parseMoney } from "@/lib/money";
import type { TillProduct } from "@/lib/till";
import { query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";

export async function loadTillCatalog(): Promise<TillProduct[]> {
  const [products, variants, tiers, stock] = await Promise.all([
    query<{
      id: string;
      name: string;
      sku: string;
      slug: string;
      price: string;
      sale_price: string | null;
      wholesale_enabled: boolean;
      wholesale_min_qty: number | null;
      unit_label: string;
      category: string | null;
      image_url: string | null;
    }>(sql`
      SELECT p.id, p.name, p.sku, p.slug, p.price::text, p.sale_price::text, p.wholesale_enabled,
             p.wholesale_min_qty, p.unit_label, c.name AS category,
             (SELECT pi.url FROM product_images pi WHERE pi.product_id = p.id
               ORDER BY pi.is_primary DESC, pi.sort_order ASC LIMIT 1) AS image_url
        FROM products p
        LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.is_active = TRUE AND p.archived_at IS NULL
       ORDER BY lower(p.name)
       LIMIT 3000
    `),
    query<{ id: string; product_id: string; name: string; sku: string; price_override: string | null }>(sql`
      SELECT v.id, v.product_id, v.name, v.sku, v.price_override::text
        FROM product_variants v
        JOIN products p ON p.id = v.product_id
       WHERE v.is_active = TRUE AND p.is_active = TRUE AND p.archived_at IS NULL
       ORDER BY v.name
    `),
    query<{ id: string; product_id: string; min_qty: number; max_qty: number | null; unit_price: string }>(sql`
      SELECT t.id, t.product_id, t.min_qty, t.max_qty, t.unit_price::text
        FROM wholesale_price_tiers t
        JOIN products p ON p.id = t.product_id
       WHERE t.is_active = TRUE AND p.is_active = TRUE AND p.archived_at IS NULL
       ORDER BY t.min_qty
    `),
    query<{ product_id: string; variant_id: string | null; available: number }>(sql`
      SELECT i.product_id, i.variant_id, GREATEST(i.on_hand - i.reserved, 0) AS available
        FROM inventory i
        JOIN products p ON p.id = i.product_id
       WHERE p.is_active = TRUE AND p.archived_at IS NULL
    `),
  ]);

  const byProduct = new Map<string, TillProduct>();
  for (const row of products.rows) {
    if (isDemoListing(row.sku, row.slug)) continue;
    byProduct.set(row.id, {
      productId: row.id,
      name: row.name,
      sku: row.sku,
      price: parseMoney(row.price),
      salePrice: row.sale_price == null ? null : parseMoney(row.sale_price),
      costPrice: null,
      wholesaleEnabled: row.wholesale_enabled,
      wholesaleMinQty: row.wholesale_min_qty,
      unitLabel: row.unit_label,
      tiers: [],
      category: row.category,
      imageUrl: row.image_url,
      available: null,
      variants: [],
    });
  }
  const variantStock = new Map<string, number>();
  for (const row of stock.rows) {
    if (row.variant_id) variantStock.set(row.variant_id, row.available);
    else {
      const product = byProduct.get(row.product_id);
      if (product) product.available = row.available;
    }
  }
  for (const row of variants.rows) {
    byProduct.get(row.product_id)?.variants.push({
      id: row.id,
      name: row.name,
      sku: row.sku,
      priceOverride: row.price_override == null ? null : parseMoney(row.price_override),
      available: variantStock.get(row.id) ?? 0,
    });
  }
  for (const row of tiers.rows) {
    byProduct.get(row.product_id)?.tiers.push({
      id: row.id,
      minQty: row.min_qty,
      maxQty: row.max_qty,
      unitPrice: parseMoney(row.unit_price),
    });
  }
  for (const product of byProduct.values()) {
    if (product.variants.length === 0 && product.available == null) product.available = 0;
  }
  return [...byProduct.values()];
}