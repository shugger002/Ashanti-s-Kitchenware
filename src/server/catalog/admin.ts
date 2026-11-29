import { query, withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { slugify } from "@/lib/utils";
import { writeAuditLog } from "@/server/auth/audit";
import { parseMoney } from "@/lib/money";
import { normalizeHex } from "@/lib/product-color";
import { moveStock, setOnHand } from "@/server/inventory/service";

export type ProductInput = {
  name: string;
  sku: string;
  slug?: string;
  description: string;
  categoryId: string | null;
  price: number;
  salePrice: number | null;
  specifications: Record<string, string>;
  isActive: boolean;
  isFeatured: boolean;
  isPromo: boolean;
  isNew: boolean;
  lowStockThreshold: number;
  seoTitle: string | null;
  seoDescription: string | null;
  initialStock?: number;
  colors?: { id?: string; name: string; hex: string; stock: number }[];
  expectedUpdatedAt?: string;
};

export class StaleProductError extends Error {
  constructor() {
    super("This listing was saved from another phone or tab. Reload and try again.");
    this.name = "StaleProductError";
  }
}

export class DuplicateSkuError extends Error {
  constructor(public sku: string) {
    super(`Sheet code ${sku} is already on the desk.`);
    this.name = "DuplicateSkuError";
  }
}

export async function upsertProduct(input: ProductInput, actorId: string, existingId?: string): Promise<string> {
  const slug = input.slug?.trim() || slugify(input.name);
  const price = parseMoney(input.price);
  const salePrice = input.salePrice == null ? null : parseMoney(input.salePrice);
  const sku = input.sku.trim();

  return withTransaction(async (db) => {
    const clash = existingId
      ? await db.query<{ id: string }>(
          sql`SELECT id FROM products WHERE lower(sku) = lower(${sku}) AND id <> ${existingId} LIMIT 1`,
        )
      : await db.query<{ id: string }>(sql`SELECT id FROM products WHERE lower(sku) = lower(${sku}) LIMIT 1`);
    if (clash.rows[0]) throw new DuplicateSkuError(sku);

    let id = existingId;
    if (id) {
      const expected = input.expectedUpdatedAt?.trim();
      const updated = expected
        ? await db.query<{ id: string }>(sql`
            UPDATE products SET
               name=${input.name}, sku=${sku}, slug=${slug}, description=${input.description},
               category_id=${input.categoryId}, price=${price}, sale_price=${salePrice},
               specifications=${JSON.stringify(input.specifications)}::jsonb, is_active=${input.isActive},
               is_featured=${input.isFeatured}, is_promo=${input.isPromo}, is_new=${input.isNew},
               low_stock_threshold=${input.lowStockThreshold}, seo_title=${input.seoTitle},
               seo_description=${input.seoDescription}, updated_at=now()
             WHERE id=${id} AND archived_at IS NULL AND updated_at = ${expected}::timestamptz
             RETURNING id
          `)
        : await db.query<{ id: string }>(sql`
            UPDATE products SET
               name=${input.name}, sku=${sku}, slug=${slug}, description=${input.description},
               category_id=${input.categoryId}, price=${price}, sale_price=${salePrice},
               specifications=${JSON.stringify(input.specifications)}::jsonb, is_active=${input.isActive},
               is_featured=${input.isFeatured}, is_promo=${input.isPromo}, is_new=${input.isNew},
               low_stock_threshold=${input.lowStockThreshold}, seo_title=${input.seoTitle},
               seo_description=${input.seoDescription}, updated_at=now()
             WHERE id=${id} AND archived_at IS NULL
             RETURNING id
          `);
      if (!updated.rows[0]) throw new StaleProductError();
    } else {
      const inserted = await db.query<{ id: string }>(sql`
        INSERT INTO products (
           name, sku, slug, description, category_id, price, sale_price, specifications,
           is_active, is_featured, is_promo, is_new, low_stock_threshold, seo_title, seo_description
         ) VALUES (${input.name},${sku},${slug},${input.description},${input.categoryId},${price},${salePrice},${JSON.stringify(input.specifications)}::jsonb,${input.isActive},${input.isFeatured},${input.isPromo},${input.isNew},${input.lowStockThreshold},${input.seoTitle},${input.seoDescription})
         RETURNING id
      `);
      id = inserted.rows[0].id;
      const hasColours = (input.colors?.filter((row) => row.name.trim()).length ?? 0) > 0;
      const stock = Math.max(0, input.initialStock ?? 0);
      if (!hasColours) {
        const inv = await db.query<{ id: string }>(sql`
          INSERT INTO inventory (product_id, variant_id, on_hand, reserved, low_stock_threshold)
           VALUES (${id}, NULL, 0, 0, ${input.lowStockThreshold})
           RETURNING id
        `);
        if (stock > 0) {
          await moveStock(db, {
            inventoryId: inv.rows[0].id,
            deltaOnHand: stock,
            reason: "Initial stock",
            source: "restock",
            actorUserId: actorId,
            notes: "Product created",
          });
        }
      }
    }
    if (input.colors) {
      await syncProductColours(db, id!, sku, input.colors, input.lowStockThreshold, actorId);
    }
    await writeAuditLog(
      {
        actorUserId: actorId,
        action: existingId ? "product.update" : "product.create",
        entityType: "product",
        entityId: id,
      },
      db,
    );
    return id!;
  });
}

async function syncProductColours(
  db: Db,
  productId: string,
  productSku: string,
  colors: { id?: string; name: string; hex: string; stock: number }[],
  lowStockThreshold: number,
  actorId: string,
) {
  const rows = colors.filter((row) => row.name.trim());
  const keepIds: string[] = [];

  for (const row of rows) {
    const name = row.name.trim();
    const hex = normalizeHex(row.hex, name);
    const attributes = JSON.stringify({ color: name, hex });
    const stock = Math.max(0, Math.floor(row.stock) || 0);
    let variantId = row.id?.trim() || "";

    if (variantId) {
      const updated = await db.query(sql`
        UPDATE product_variants
         SET name = ${name}, attributes = ${attributes}::jsonb, is_active = TRUE
         WHERE id = ${variantId} AND product_id = ${productId}
         RETURNING id
      `);
      if (!updated.rows[0]) variantId = "";
    }

    if (!variantId) {
      const sku = `${productSku}-${slugify(name)}`.slice(0, 80);
      const inserted = await db.query<{ id: string }>(sql`
        INSERT INTO product_variants (product_id, sku, name, attributes, is_active)
         VALUES (${productId}, ${sku}, ${name}, ${attributes}::jsonb, TRUE)
         ON CONFLICT (sku) DO UPDATE SET name = EXCLUDED.name, attributes = EXCLUDED.attributes, is_active = TRUE
         RETURNING id
      `);
      variantId = inserted.rows[0].id;
    }

    keepIds.push(variantId);
    const existing = await db.query<{ id: string }>(sql`SELECT id FROM inventory WHERE variant_id = ${variantId}`);
    const inventoryId =
      existing.rows[0]?.id ??
      (
        await db.query<{ id: string }>(sql`
          INSERT INTO inventory (product_id, variant_id, on_hand, reserved, low_stock_threshold)
           VALUES (${productId}, ${variantId}, 0, 0, ${lowStockThreshold})
           RETURNING id
        `)
      ).rows[0].id;
    await setOnHand(db, { inventoryId, target: stock, reason: `Colour stock set: ${name}`, actorUserId: actorId });
  }

  const held = await db.query<{ n: string }>(sql`
    SELECT count(*)::text AS n FROM inventory
     WHERE product_id = ${productId} AND reserved > 0
       AND CASE WHEN cardinality(${keepIds}::uuid[]) > 0
                THEN variant_id IS NULL OR NOT (variant_id = ANY(${keepIds}::uuid[]))
                ELSE variant_id IS NOT NULL END
  `);
  if (Number(held.rows[0]?.n ?? 0) > 0) {
    throw new Error("Some of this stock is held by unpaid orders. Wait for them to clear before removing a colour.");
  }

  if (keepIds.length > 0) {
    await db.query(
      sql`DELETE FROM product_variants WHERE product_id = ${productId} AND NOT (id = ANY(${keepIds}::uuid[]))`,
    );
    await db.query(sql`DELETE FROM inventory WHERE product_id = ${productId} AND variant_id IS NULL`);
    await db.query(sql`UPDATE products SET has_variants = TRUE, updated_at = now() WHERE id = ${productId}`);
  } else {
    await db.query(sql`DELETE FROM product_variants WHERE product_id = ${productId}`);
    await db.query(sql`UPDATE products SET has_variants = FALSE, updated_at = now() WHERE id = ${productId}`);
    const parent = await db.query(sql`SELECT id FROM inventory WHERE product_id = ${productId} AND variant_id IS NULL`);
    if (!parent.rows[0]) {
      await db.query(sql`
        INSERT INTO inventory (product_id, variant_id, on_hand, reserved, low_stock_threshold)
         VALUES (${productId}, NULL, 0, 0, ${lowStockThreshold})
      `);
    }
  }
}

export async function importProductsFromCsv(input: {
  rows: {
    line: number;
    name: string;
    sku: string;
    price: number;
    salePrice: number | null;
    stock: number;
    category: string;
    description: string;
    listed: boolean;
    featured: boolean;
    isNew: boolean;
    lowStock: number;
    slug: string;
    imageUrl: string;
  }[];
  actorId: string;
}): Promise<{ created: string[]; skipped: string[]; errors: string[] }> {
  const created: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  const categories = await query<{ id: string; name: string; slug: string }>(
    sql`SELECT id, name, slug FROM categories`,
  );
  const categoryByKey = new Map<string, string>();
  for (const row of categories.rows) {
    categoryByKey.set(row.name.trim().toLowerCase(), row.id);
    categoryByKey.set(row.slug.trim().toLowerCase(), row.id);
  }

  for (const row of input.rows) {
    const existing = await query<{ id: string }>(
      sql`SELECT id FROM products WHERE lower(sku) = lower(${row.sku}) LIMIT 1`,
    );
    if (existing.rows[0]) {
      let categoryId: string | null = null;
      if (row.category) {
        categoryId = categoryByKey.get(row.category.trim().toLowerCase()) ?? null;
      }
      await query(sql`
        UPDATE products
           SET name = ${row.name},
               description = ${row.description},
               category_id = ${categoryId},
               price = ${row.price},
               sale_price = ${row.salePrice},
               is_active = ${row.listed},
               is_featured = ${row.featured},
               is_new = ${row.isNew},
               archived_at = NULL,
               updated_at = now()
         WHERE id = ${existing.rows[0].id}
      `);
      const productId = existing.rows[0].id;
      await withTransaction(async (db) => {
        const inv = await db.query<{ id: string }>(
          sql`SELECT id FROM inventory WHERE product_id = ${productId} AND variant_id IS NULL`,
        );
        if (!inv.rows[0]) return;
        await setOnHand(db, {
          inventoryId: inv.rows[0].id,
          target: row.stock,
          reason: "Product CSV stock",
          actorUserId: input.actorId,
          notes: `CSV line ${row.line}`,
        });
      });
      skipped.push(row.sku);
      continue;
    }
    let categoryId: string | null = null;
    if (row.category) {
      categoryId = categoryByKey.get(row.category.trim().toLowerCase()) ?? null;
      if (!categoryId) {
        errors.push(`Line ${row.line} (${row.sku}): unknown category "${row.category}".`);
        continue;
      }
    }
    try {
      let slug = (row.slug || slugify(row.name)).slice(0, 80);
      const slugTaken = await query(sql`SELECT 1 FROM products WHERE slug = ${slug}`);
      if (slugTaken.rows[0]) slug = `${slug}-${slugify(row.sku)}`.slice(0, 80);
      const id = await upsertProduct(
        {
          name: row.name,
          sku: row.sku,
          slug,
          description: row.description,
          categoryId,
          price: row.price,
          salePrice: row.salePrice,
          specifications: {},
          isActive: row.listed,
          isFeatured: row.featured,
          isPromo: false,
          isNew: row.isNew,
          lowStockThreshold: row.lowStock,
          seoTitle: null,
          seoDescription: null,
          initialStock: row.stock,
        },
        input.actorId,
      );
      if (row.imageUrl) {
        await addProductImage({
          productId: id,
          url: row.imageUrl,
          storageKey: `csv:${row.sku}`,
          alt: row.name,
          isPrimary: true,
        });
      }
      created.push(row.sku);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not create product.";
      errors.push(`Line ${row.line} (${row.sku}): ${message}`);
    }
  }
  return { created, skipped, errors };
}

export async function setProductActive(id: string, isActive: boolean, actorId: string): Promise<void> {
  await query(
    sql`UPDATE products SET is_active = ${isActive}, updated_at = now() WHERE id = ${id} AND archived_at IS NULL`,
  );
  await writeAuditLog({
    actorUserId: actorId,
    action: isActive ? "product.show" : "product.hide",
    entityType: "product",
    entityId: id,
  });
}

export async function archiveProduct(id: string, actorId: string): Promise<void> {
  await query(sql`UPDATE products SET archived_at = now(), is_active = FALSE WHERE id = ${id}`);
  await writeAuditLog({
    actorUserId: actorId,
    action: "product.archive",
    entityType: "product",
    entityId: id,
  });
}

export async function addProductImage(input: {
  productId: string;
  url: string;
  storageKey: string;
  alt: string;
  isPrimary: boolean;
  replacePrimary?: boolean;
}): Promise<void> {
  const previousPrimary =
    input.isPrimary && input.replacePrimary
      ? (
          await query<{ id: string }>(
            sql`SELECT id FROM product_images WHERE product_id = ${input.productId} AND is_primary = TRUE`,
          )
        ).rows.map((row) => row.id)
      : [];
  if (input.isPrimary) {
    await query(sql`UPDATE product_images SET is_primary = FALSE WHERE product_id = ${input.productId}`);
  }
  await query(sql`
    INSERT INTO product_images (product_id, url, storage_key, alt, is_primary)
     VALUES (${input.productId},${input.url},${input.storageKey},${input.alt},${input.isPrimary})
  `);
  for (const id of previousPrimary) {
    await query(sql`DELETE FROM product_images WHERE id = ${id} AND product_id = ${input.productId}`);
  }
}

export async function setProductImagePrimary(productId: string, imageId: string): Promise<void> {
  const owned = await query<{ id: string }>(
    sql`SELECT id FROM product_images WHERE id = ${imageId} AND product_id = ${productId} LIMIT 1`,
  );
  if (!owned.rows[0]) throw new Error("Photo not found");
  await query(sql`UPDATE product_images SET is_primary = FALSE WHERE product_id = ${productId}`);
  await query(sql`UPDATE product_images SET is_primary = TRUE WHERE id = ${imageId} AND product_id = ${productId}`);
}

export async function deleteProductImage(productId: string, imageId: string): Promise<void> {
  const owned = await query<{ id: string; is_primary: boolean }>(
    sql`SELECT id, is_primary FROM product_images WHERE id = ${imageId} AND product_id = ${productId} LIMIT 1`,
  );
  if (!owned.rows[0]) throw new Error("Photo not found");
  await query(sql`DELETE FROM product_images WHERE id = ${imageId} AND product_id = ${productId}`);
  if (owned.rows[0].is_primary) {
    const next = await query<{ id: string }>(
      sql`SELECT id FROM product_images WHERE product_id = ${productId} ORDER BY sort_order ASC, id ASC LIMIT 1`,
    );
    if (next.rows[0]) {
      await query(sql`UPDATE product_images SET is_primary = TRUE WHERE id = ${next.rows[0].id}`);
    }
  }
}

export async function setProductPromo(productId: string, inPromo: boolean, actorId: string): Promise<void> {
  await query(
    sql`UPDATE products SET is_promo = ${inPromo}, updated_at = now() WHERE id = ${productId} AND archived_at IS NULL`,
  );
  await writeAuditLog({
    actorUserId: actorId,
    action: inPromo ? "product.promo.add" : "product.promo.remove",
    entityType: "product",
    entityId: productId,
    metadata: { inPromo },
  });
}

export async function setProductSalePrice(
  productId: string,
  salePrice: number | null,
  actorId: string,
): Promise<void> {
  await query(
    sql`UPDATE products SET sale_price = ${salePrice}, updated_at = now() WHERE id = ${productId} AND archived_at IS NULL`,
  );
  await writeAuditLog({
    actorUserId: actorId,
    action: "product.sale_price",
    entityType: "product",
    entityId: productId,
    metadata: { salePrice },
  });
}

export async function upsertCategory(input: {
  id?: string;
  name: string;
  slug?: string;
  description: string;
  isActive: boolean;
}): Promise<void> {
  const slug = input.slug?.trim() || slugify(input.name);
  if (input.id) {
    await query(
      sql`UPDATE categories SET name=${input.name}, slug=${slug}, description=${input.description}, is_active=${input.isActive} WHERE id=${input.id}`,
    );
    return;
  }
  await query(
    sql`INSERT INTO categories (name, slug, description, is_active) VALUES (${input.name},${slug},${input.description},${input.isActive})`,
  );
}
