import { unstable_cache } from "next/cache";
import { query } from "@/server/db/pool";
import { likeContains, sql, sqlAnd } from "@/server/db/sql";
import type { Category, ProductCard, ProductColorOption, ProductDetail, ProductImage, ProductVariant } from "@/server/catalog/types";
import { filterDemoProducts, getDemoProduct } from "@/content/demo-catalog";
import { sharpCatalogPhoto } from "@/lib/catalog-photos";
import { colorsFromVariants, normalizeHex } from "@/lib/product-color";
import { isUuid } from "@/lib/utils";

const DEMO_CATEGORIES: Category[] = [
  { id: "demo-cat-cookware", slug: "cookware", name: "Cookware", description: "Pots, pans, and sets.", imageUrl: "/demo/pot-set.jpg", sortOrder: 10, isActive: true, parentId: null },
  { id: "demo-cat-cookware-sets", slug: "cookware-sets", name: "Cookware sets", description: "Multi-piece pot and pan sets.", imageUrl: "/demo/pot-set.jpg", sortOrder: 11, isActive: true, parentId: "demo-cat-cookware" },
  { id: "demo-cat-soup-pots", slug: "soup-pots", name: "Soup pots", description: "Single soup pots.", imageUrl: null, sortOrder: 12, isActive: true, parentId: "demo-cat-cookware" },
  { id: "demo-cat-cooking-pots", slug: "cooking-pots", name: "Cooking pots", description: "Large round and rectangle cooking pots.", imageUrl: null, sortOrder: 13, isActive: true, parentId: "demo-cat-cookware" },
  { id: "demo-cat-appliances", slug: "kitchen-appliances", name: "Kitchen Appliances", description: "Blenders, cookers, fryers, and related appliances.", imageUrl: "/demo/blender.jpg", sortOrder: 20, isActive: true, parentId: null },
  { id: "demo-cat-blenders", slug: "blenders", name: "Blenders", description: "Jug and multi-function blenders.", imageUrl: null, sortOrder: 21, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-juicers", slug: "juicers", name: "Juicers", description: "Slow juicers.", imageUrl: null, sortOrder: 22, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-microwaves", slug: "microwave-ovens", name: "Microwave ovens", description: "Countertop microwave ovens.", imageUrl: null, sortOrder: 23, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-kettles", slug: "kettles", name: "Kettles", description: "Electric kettles.", imageUrl: null, sortOrder: 24, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-food-warmers", slug: "food-warmers", name: "Food warmers", description: "Electric food warmers.", imageUrl: null, sortOrder: 25, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-rice-cookers", slug: "rice-cookers", name: "Rice cookers", description: "Rice cookers.", imageUrl: null, sortOrder: 26, isActive: true, parentId: "demo-cat-appliances" },
  { id: "demo-cat-tableware", slug: "tableware", name: "Tableware", description: "Plates, serving pieces, and dining sets.", imageUrl: "/demo/tableware.jpg", sortOrder: 30, isActive: true, parentId: null },
  { id: "demo-cat-cutlery", slug: "cutlery", name: "Cutlery", description: "Spoons and cutlery sets.", imageUrl: null, sortOrder: 31, isActive: true, parentId: "demo-cat-tableware" },
  { id: "demo-cat-drinkware", slug: "drinkware", name: "Drinkware", description: "Cups and drinking pieces.", imageUrl: null, sortOrder: 32, isActive: true, parentId: "demo-cat-tableware" },
  { id: "demo-cat-storage", slug: "storage-insulation", name: "Insulation & Food Storage", description: "Racks, lunch boxes, insulation, and food storage.", imageUrl: "/demo/storage-rack.jpg", sortOrder: 40, isActive: true, parentId: null },
  { id: "demo-cat-food-storage", slug: "food-storage", name: "Food storage", description: "Boxes and food containers.", imageUrl: null, sortOrder: 41, isActive: true, parentId: "demo-cat-storage" },
  { id: "demo-cat-cool-boxes", slug: "cool-boxes", name: "Cool boxes", description: "Insulated cool boxes.", imageUrl: null, sortOrder: 42, isActive: true, parentId: "demo-cat-storage" },
  { id: "demo-cat-shoe-racks", slug: "shoe-racks", name: "Shoe racks", description: "Shoe racks.", imageUrl: null, sortOrder: 43, isActive: true, parentId: "demo-cat-storage" },
  { id: "demo-cat-home", slug: "home-essentials", name: "Home Essentials", description: "Household items sold alongside the kitchen range.", imageUrl: "/demo/kettle.jpg", sortOrder: 50, isActive: true, parentId: null },
  { id: "demo-cat-furniture", slug: "furniture", name: "Furniture", description: "Chairs, tables, sofas, and dressing tables.", imageUrl: null, sortOrder: 51, isActive: true, parentId: "demo-cat-home" },
  { id: "demo-cat-outdoor", slug: "outdoor-shade", name: "Outdoor shade", description: "Sunshades, awnings, and outdoor seating.", imageUrl: null, sortOrder: 52, isActive: true, parentId: "demo-cat-home" },
  { id: "demo-cat-fans", slug: "fans", name: "Fans", description: "Desk, mini, and handheld fans.", imageUrl: null, sortOrder: 53, isActive: true, parentId: "demo-cat-home" },
  { id: "demo-cat-ac", slug: "air-conditioners", name: "Air conditioners", description: "Room air conditioners.", imageUrl: null, sortOrder: 54, isActive: true, parentId: "demo-cat-home" },
  { id: "demo-cat-soap", slug: "soap-dispensers", name: "Soap dispensers", description: "Press and sensor soap dispensers.", imageUrl: null, sortOrder: 55, isActive: true, parentId: "demo-cat-home" },
];

function available(onHand: string | number, reserved: string | number): number {
  return Number(onHand) - Number(reserved);
}

async function listCategoriesLive(activeOnly: boolean): Promise<Category[]> {
  if (!process.env.DATABASE_URL) return DEMO_CATEGORIES.filter((c) => !activeOnly || c.isActive);
  const result = await query<{
    id: string;
    slug: string;
    name: string;
    description: string | null;
    image_url: string | null;
    sort_order: number;
    is_active: boolean;
    parent_id: string | null;
    listed_count: string;
  }>(sql`
    SELECT c.id, c.slug, c.name, c.description, c.image_url, c.sort_order, c.is_active, c.parent_id,
            COALESCE(listed.n, 0)::text AS listed_count
     FROM categories c
     LEFT JOIN (
       SELECT category_id, count(*)::int AS n
        FROM products
        WHERE archived_at IS NULL AND is_active = TRUE
        GROUP BY category_id
     ) listed ON listed.category_id = c.id
     ${activeOnly ? sql`WHERE c.is_active = TRUE` : sql``}
     ORDER BY c.sort_order, c.name
  `);
  const mapped = result.rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    imageUrl: row.image_url,
    sortOrder: row.sort_order,
    isActive: row.is_active,
    parentId: row.parent_id,
    listedCount: Number(row.listed_count),
  }));
  return mapped.length > 0 ? mapped : DEMO_CATEGORIES.filter((c) => !activeOnly || c.isActive);
}

export async function listCategories(activeOnly = true): Promise<Category[]> {
  if (!process.env.DATABASE_URL) return DEMO_CATEGORIES.filter((c) => !activeOnly || c.isActive);
  return unstable_cache(
    () => listCategoriesLive(activeOnly),
    ["list-categories", activeOnly ? "active" : "all"],
    { revalidate: 60, tags: ["catalog"] },
  )();
}

export async function countDemoListings(): Promise<number> {
  if (!process.env.DATABASE_URL) return 0;
  return unstable_cache(
    async () => {
      const result = await query<{ count: string }>(sql`
        SELECT count(*)::text AS count
         FROM products
         WHERE archived_at IS NULL
           AND (sku ILIKE 'DEMO-%' OR slug ILIKE 'demo-%')
      `);
      return Number(result.rows[0]?.count ?? 0);
    },
    ["count-demo-listings"],
    { revalidate: 60, tags: ["catalog"] },
  )();
}

export async function countOnSaleProducts(): Promise<number> {
  if (!process.env.DATABASE_URL) {
    return filterDemoProducts({ onSale: true }).length;
  }
  return unstable_cache(
    async () => {
      const result = await query<{ count: string }>(sql`
        SELECT count(*)::text AS count
         FROM products
         WHERE archived_at IS NULL
           AND is_active = TRUE
           AND (
             is_promo = TRUE
             OR (sale_price IS NOT NULL AND sale_price < price)
           )
      `);
      return Number(result.rows[0]?.count ?? 0);
    },
    ["count-promo"],
    { revalidate: 30, tags: ["catalog"] },
  )();
}

function demoSearch(filters: ShopFilters) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(48, Math.max(1, filters.pageSize ?? 12));
  const resolved = filters.category ? resolveCategorySlug(filters.category) : undefined;
  const current = resolved ? DEMO_CATEGORIES.find((c) => c.slug === resolved) : undefined;
  const childSlugs = current ? DEMO_CATEGORIES.filter((c) => c.parentId === current.id).map((c) => c.slug) : [];
  let all = filterDemoProducts({
    ...filters,
    category: resolved && childSlugs.length === 0 ? resolved : undefined,
  });
  if (resolved && childSlugs.length > 0) {
    const allowed = new Set([resolved, ...childSlugs]);
    all = all.filter((p) => p.categorySlug && allowed.has(p.categorySlug));
  }
  const start = (page - 1) * pageSize;
  return {
    items: all.slice(start, start + pageSize),
    total: all.length,
    page,
    pageSize,
  };
}

const CATEGORY_ALIASES: Record<string, string> = {
  "cooking-ware": "cookware",
  insulations: "storage-insulation",
  "insulation-food-storage": "storage-insulation",
};

export function resolveCategorySlug(slug: string) {
  return CATEGORY_ALIASES[slug] ?? slug;
}

export async function getCategoryBySlug(slug: string): Promise<Category | null> {
  const resolved = resolveCategorySlug(slug);
  const cats = await listCategories(false);
  return cats.find((c) => c.slug === resolved && c.isActive) ?? null;
}

type ShopFilters = {
  q?: string;
  category?: string;
  minPrice?: number;
  maxPrice?: number;
  inStock?: boolean;
  sort?: "newest" | "price_asc" | "price_desc" | "featured";
  page?: number;
  pageSize?: number;
  featured?: boolean;
  isNew?: boolean;
  onSale?: boolean;
  inPromo?: boolean;
  includeInactive?: boolean;
};

function catalogCacheKey(filters: ShopFilters) {
  return JSON.stringify({
    q: filters.q ?? "",
    category: filters.category ?? "",
    minPrice: filters.minPrice ?? null,
    maxPrice: filters.maxPrice ?? null,
    inStock: Boolean(filters.inStock),
    sort: filters.sort ?? "",
    page: filters.page ?? 1,
    pageSize: filters.pageSize ?? 12,
    featured: Boolean(filters.featured),
    isNew: Boolean(filters.isNew),
    onSale: Boolean(filters.onSale),
    inPromo: Boolean(filters.inPromo),
    includeInactive: Boolean(filters.includeInactive),
  });
}

export async function searchProducts(filters: ShopFilters): Promise<{
  items: ProductCard[];
  total: number;
  page: number;
  pageSize: number;
}> {
  if (!process.env.DATABASE_URL || filters.includeInactive) {
    return searchProductsLive(filters);
  }
  return unstable_cache(
    () => searchProductsLive(filters),
    ["catalog-search", catalogCacheKey(filters)],
    { revalidate: 30, tags: ["catalog"] },
  )();
}

async function searchProductsLive(filters: ShopFilters): Promise<{
  items: ProductCard[];
  total: number;
  page: number;
  pageSize: number;
}> {
  if (!process.env.DATABASE_URL) {
    return demoSearch(filters);
  }
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(48, Math.max(1, filters.pageSize ?? 12));
  const where = [sql`p.archived_at IS NULL`];

  if (!filters.includeInactive) {
    where.push(sql`p.is_active = TRUE`);
  }
  if (filters.q) {
    const pattern = likeContains(filters.q);
    where.push(
      sql`(p.name ILIKE ${pattern} ESCAPE E'\\\\' OR p.sku ILIKE ${pattern} ESCAPE E'\\\\' OR p.description ILIKE ${pattern} ESCAPE E'\\\\')`,
    );
  }
  if (filters.category) {
    const categorySlug = resolveCategorySlug(filters.category);
    const cats = await listCategories(false);
    const current = cats.find((c) => c.slug === categorySlug);
    const slugs = current
      ? [current.slug, ...cats.filter((c) => c.parentId === current.id).map((c) => c.slug)]
      : [categorySlug];
    where.push(sql`c.slug = ANY(${slugs})`);
  }
  if (filters.minPrice != null) {
    where.push(sql`COALESCE(p.sale_price, p.price) >= ${filters.minPrice}`);
  }
  if (filters.maxPrice != null) {
    where.push(sql`COALESCE(p.sale_price, p.price) <= ${filters.maxPrice}`);
  }
  if (filters.featured) where.push(sql`p.is_featured = TRUE`);
  if (filters.isNew) where.push(sql`p.is_new = TRUE`);
  if (filters.onSale) where.push(sql`p.sale_price IS NOT NULL AND p.sale_price < p.price`);
  if (filters.inPromo) {
    where.push(sql`(p.is_promo = TRUE OR (p.sale_price IS NOT NULL AND p.sale_price < p.price))`);
  }
  if (filters.inStock) {
    where.push(sql`EXISTS (
      SELECT 1 FROM inventory i
      WHERE i.product_id = p.id AND i.on_hand > i.reserved
    )`);
  }

  const order =
    filters.sort === "price_asc"
      ? sql`COALESCE(p.sale_price, p.price) ASC`
      : filters.sort === "price_desc"
        ? sql`COALESCE(p.sale_price, p.price) DESC`
        : filters.sort === "featured"
          ? sql`p.is_featured DESC, p.created_at DESC`
          : filters.onSale || filters.inPromo
            ? sql`p.is_promo DESC, (p.price - COALESCE(p.sale_price, p.price)) / NULLIF(p.price, 0) DESC, p.updated_at DESC`
            : sql`p.created_at DESC`;

  const whereSql = sqlAnd(where);
  const offset = (page - 1) * pageSize;
  const [count, result] = await Promise.all([
    query<{ count: string }>(sql`
    SELECT count(*)::text AS count
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE ${whereSql}
  `),
    query<{
    id: string;
    slug: string;
    name: string;
    sku: string;
    price: string;
    sale_price: string | null;
    currency: string;
    is_new: boolean;
    is_featured: boolean;
    is_promo: boolean;
    is_active: boolean;
    category_slug: string | null;
    category_name: string | null;
    image_id: string | null;
    image_url: string | null;
    image_alt: string | null;
    storage_key: string | null;
    available: string;
    colors: { variantId: string; name: string; hex: string }[] | string;
    review_count: string;
    rating_average: string | null;
  }>(sql`
    SELECT p.id, p.slug, p.name, p.sku, p.price::text, p.sale_price::text, p.currency,
            p.is_new, p.is_featured, p.is_promo, p.is_active, c.slug AS category_slug, c.name AS category_name,
            img.id AS image_id, img.url AS image_url, img.alt AS image_alt, img.storage_key,
            COALESCE(inv.available, 0)::text AS available,
            COALESCE(pal.colors, '[]'::json) AS colors,
            COALESCE(rev.review_count, 0)::text AS review_count,
            rev.rating_average::text AS rating_average
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN (
       SELECT product_id, SUM(GREATEST(on_hand - reserved, 0)) AS available
        FROM inventory
        GROUP BY product_id
     ) inv ON inv.product_id = p.id
     LEFT JOIN (
       SELECT product_id, COUNT(*)::int AS review_count, AVG(rating) AS rating_average
        FROM product_reviews
        WHERE is_published = TRUE
        GROUP BY product_id
     ) rev ON rev.product_id = p.id
     LEFT JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object(
         'variantId', v.id,
         'name', COALESCE(v.attributes->>'color', v.name),
         'hex', COALESCE(NULLIF(v.attributes->>'hex', ''), '#888888')
       ) ORDER BY v.name), '[]'::json) AS colors
        FROM product_variants v
        WHERE v.product_id = p.id AND v.is_active = TRUE
     ) pal ON TRUE
     LEFT JOIN LATERAL (
       SELECT * FROM product_images pi
       WHERE pi.product_id = p.id
       ORDER BY pi.is_primary DESC, pi.sort_order ASC
       LIMIT 1
     ) img ON TRUE
     WHERE ${whereSql}
     ORDER BY ${order}
     LIMIT ${pageSize} OFFSET ${offset}
  `),
  ]);
  const total = Number(count.rows[0]?.count ?? 0);
  if (total === 0) {
    return { items: [], total: 0, page, pageSize };
  }

  return {
    total,
    page,
    pageSize,
    items: result.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      sku: row.sku,
      price: row.price,
      salePrice: row.sale_price,
      currency: row.currency,
      isNew: row.is_new,
      isFeatured: row.is_featured,
      isPromo: row.is_promo,
      isActive: row.is_active,
      categorySlug: row.category_slug,
      categoryName: row.category_name,
      available: Number(row.available),
      colors: parseColors(row.colors),
      reviewCount: Number(row.review_count),
      ratingAverage: row.rating_average == null ? null : Number(row.rating_average),
      primaryImage: (() => {
        const sharp = sharpCatalogPhoto(row.slug);
        if (sharp) {
          return {
            id: row.image_id ?? row.id,
            url: sharp.url,
            alt: sharp.alt,
            isPrimary: true,
            storageKey: row.storage_key ?? "",
          };
        }
        return row.image_id
          ? {
              id: row.image_id,
              url: row.image_url ?? "",
              alt: row.image_alt ?? row.name,
              isPrimary: true,
              storageKey: row.storage_key ?? "",
            }
          : null;
      })(),
    })),
  };
}

export type AdminProductRow = {
  id: string;
  name: string;
  sku: string;
  slug: string;
  price: string;
  salePrice: string | null;
  categoryName: string | null;
  available: number;
  isActive: boolean;
  isFeatured: boolean;
  isPromo: boolean;
  imageUrl: string | null;
};

export type AdminProductShopFilter = "on" | "hidden" | "nophoto";

export async function listAdminProducts(filters: {
  q?: string;
  shop?: AdminProductShopFilter | "";
} = {}): Promise<AdminProductRow[]> {
  const q = filters.q;
  const shop = filters.shop ?? "";
  if (!process.env.DATABASE_URL) {
    let items = demoSearch({ q, includeInactive: true, pageSize: 80 }).items.map((item) => ({
      id: item.id,
      name: item.name,
      sku: item.sku,
      slug: item.slug,
      price: item.price,
      salePrice: item.salePrice,
      categoryName: item.categoryName,
      available: item.available,
      isActive: item.isActive,
      isFeatured: item.isFeatured,
      isPromo: item.isPromo,
      imageUrl: item.primaryImage?.url ?? null,
    }));
    if (shop === "on") items = items.filter((item) => item.isActive);
    if (shop === "hidden") items = items.filter((item) => !item.isActive);
    if (shop === "nophoto") items = items.filter((item) => !item.imageUrl);
    return items;
  }
  const where = [sql`p.archived_at IS NULL`];
  if (q?.trim()) {
    const pattern = likeContains(q.trim());
    where.push(
      sql`(p.name ILIKE ${pattern} ESCAPE E'\\\\' OR p.sku ILIKE ${pattern} ESCAPE E'\\\\')`,
    );
  }
  if (shop === "on") where.push(sql`p.is_active = TRUE`);
  if (shop === "hidden") where.push(sql`p.is_active = FALSE`);
  if (shop === "nophoto") {
    where.push(sql`NOT EXISTS (SELECT 1 FROM product_images pi WHERE pi.product_id = p.id)`);
  }
  const result = await query<{
    id: string;
    name: string;
    sku: string;
    slug: string;
    price: string;
    sale_price: string | null;
    category_name: string | null;
    available: string;
    is_active: boolean;
    is_featured: boolean;
    is_promo: boolean;
    image_url: string | null;
  }>(sql`
    SELECT p.id, p.name, p.sku, p.slug, p.price::text, p.sale_price::text, p.is_active, p.is_featured, p.is_promo,
            c.name AS category_name,
            img.url AS image_url,
            COALESCE((
              SELECT SUM(GREATEST(i.on_hand - i.reserved, 0)) FROM inventory i WHERE i.product_id = p.id
            ), 0)::text AS available
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN LATERAL (
       SELECT url FROM product_images pi
       WHERE pi.product_id = p.id
       ORDER BY pi.is_primary DESC, pi.sort_order ASC
       LIMIT 1
     ) img ON TRUE
     WHERE ${sqlAnd(where)}
     ORDER BY p.name ASC
     LIMIT 200
  `);
  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    sku: row.sku,
    slug: row.slug,
    price: row.price,
    salePrice: row.sale_price,
    categoryName: row.category_name,
    available: Number(row.available),
    isActive: row.is_active,
    isFeatured: row.is_featured,
    isPromo: row.is_promo,
    imageUrl: row.image_url,
  }));
}

export async function getProductBySlug(slug: string, opts?: { includeInactive?: boolean }): Promise<ProductDetail | null> {
  if (!process.env.DATABASE_URL) return getDemoProduct(slug);
  if (opts?.includeInactive) return loadProductBySlug(slug, opts);
  return unstable_cache(() => loadProductBySlug(slug), ["product-by-slug", slug], {
    revalidate: 60,
    tags: ["catalog"],
  })();
}

async function loadProductBySlug(slug: string, opts?: { includeInactive?: boolean }): Promise<ProductDetail | null> {
  const result = await query<{
    id: string;
    slug: string;
    name: string;
    sku: string;
    description: string;
    specifications: Record<string, string>;
    price: string;
    sale_price: string | null;
    currency: string;
    is_new: boolean;
    is_featured: boolean;
    is_promo: boolean;
    is_active: boolean;
    has_variants: boolean;
    seo_title: string | null;
    seo_description: string | null;
    category_id: string | null;
    category_slug: string | null;
    category_name: string | null;
    low_stock_threshold: number;
    review_count: string;
    rating_average: string | null;
    updated_at: string;
  }>(sql`
    SELECT p.id, p.slug, p.name, p.sku, p.description, p.specifications,
            p.price::text AS price, p.sale_price::text AS sale_price, p.currency,
            p.is_new, p.is_featured, p.is_promo, p.is_active, p.has_variants,
            p.seo_title, p.seo_description, p.category_id, p.low_stock_threshold,
            p.updated_at::text AS updated_at,
            c.slug AS category_slug, c.name AS category_name,
            COALESCE((
              SELECT COUNT(*)::text FROM product_reviews r
              WHERE r.product_id = p.id AND r.is_published = TRUE
            ), '0') AS review_count,
            (SELECT AVG(r.rating)::text FROM product_reviews r
             WHERE r.product_id = p.id AND r.is_published = TRUE) AS rating_average
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.slug = ${slug} AND p.archived_at IS NULL
       ${opts?.includeInactive ? sql`` : sql`AND p.is_active = TRUE`}
  `);
  const row = result.rows[0];
  if (!row) return null;

  const [images, variants, inv] = await Promise.all([
    query<{
      id: string;
      url: string;
      alt: string;
      is_primary: boolean;
      storage_key: string;
    }>(sql`
      SELECT id, url, alt, is_primary, storage_key FROM product_images
       WHERE product_id = ${row.id} ORDER BY is_primary DESC, sort_order ASC
    `),
    query<{
      id: string;
      sku: string;
      name: string;
      attributes: Record<string, string>;
      price_override: string | null;
      is_active: boolean;
      on_hand: string | null;
      reserved: string | null;
    }>(sql`
      SELECT v.id, v.sku, v.name, v.attributes, v.price_override::text, v.is_active,
              i.on_hand::text, i.reserved::text
       FROM product_variants v
       LEFT JOIN inventory i ON i.variant_id = v.id
       WHERE v.product_id = ${row.id}
       ORDER BY v.name
    `),
    query<{ on_hand: string; reserved: string }>(sql`
      SELECT COALESCE(SUM(on_hand),0)::text AS on_hand, COALESCE(SUM(reserved),0)::text AS reserved
       FROM inventory WHERE product_id = ${row.id}
    `),
  ]);

  const sharp = sharpCatalogPhoto(row.slug);
  const imageList: ProductImage[] = [
    ...(sharp
      ? [
          {
            id: `sharp-${row.id}`,
            url: sharp.url,
            alt: sharp.alt,
            isPrimary: true,
            storageKey: "",
          },
        ]
      : []),
    ...images.rows.map((img) => ({
      id: img.id,
      url: img.url,
      alt: img.alt,
      isPrimary: sharp ? false : img.is_primary,
      storageKey: img.storage_key,
    })),
  ];

  const variantList: ProductVariant[] = variants.rows.map((v) => ({
    id: v.id,
    sku: v.sku,
    name: v.name,
    attributes: v.attributes ?? {},
    priceOverride: v.price_override,
    isActive: v.is_active,
    onHand: Number(v.on_hand ?? 0),
    reserved: Number(v.reserved ?? 0),
  }));

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    sku: row.sku,
    description: row.description,
    specifications: row.specifications ?? {},
    price: row.price,
    salePrice: row.sale_price,
    currency: row.currency,
    isNew: row.is_new,
    isFeatured: row.is_featured,
    isPromo: row.is_promo,
    isActive: row.is_active,
    hasVariants: row.has_variants,
    seoTitle: row.seo_title,
    seoDescription: row.seo_description,
    categoryId: row.category_id,
    categorySlug: row.category_slug,
    categoryName: row.category_name,
    lowStockThreshold: row.low_stock_threshold,
    available: available(inv.rows[0]?.on_hand ?? 0, inv.rows[0]?.reserved ?? 0),
    images: imageList,
    variants: variantList,
    colors: colorsFromVariants(variantList),
    reviewCount: Number(row.review_count),
    ratingAverage: row.rating_average == null ? null : Number(row.rating_average),
    primaryImage: imageList[0] ?? null,
    updatedAt: row.updated_at,
  };
}

function parseColors(value: { variantId: string; name: string; hex: string }[] | string | null): ProductColorOption[] {
  const rows = typeof value === "string" ? (JSON.parse(value) as { variantId: string; name: string; hex: string }[]) : (value ?? []);
  return rows.map((row) => ({
    variantId: row.variantId,
    name: row.name,
    hex: normalizeHex(row.hex, row.name),
  }));
}

export async function relatedProducts(
  productId: string,
  categorySlug: string | null,
): Promise<ProductCard[]> {
  if (!categorySlug) return [];
  const { items } = await searchProducts({ category: categorySlug, pageSize: 8 });
  return items.filter((p) => p.id !== productId).slice(0, 4);
}

export async function getProductById(id: string): Promise<ProductDetail | null> {
  if (!isUuid(id)) return null;
  const slug = await query<{ slug: string }>(sql`SELECT slug FROM products WHERE id = ${id}`);
  if (!slug.rows[0]) return null;
  return getProductBySlug(slug.rows[0].slug, { includeInactive: true });
}
