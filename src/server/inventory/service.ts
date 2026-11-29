import { query, withTransaction, type Db } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";

export type InventoryRow = {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  slug: string;
  isActive: boolean;
  isDemo: boolean;
  variantId: string | null;
  variantName: string | null;
  imageUrl: string | null;
  imageAlt: string | null;
  onHand: number;
  reserved: number;
  available: number;
  lowStockThreshold: number;
};

export function isStockOut(row: Pick<InventoryRow, "available">) {
  return row.available <= 0;
}

export function isStockLow(row: Pick<InventoryRow, "available" | "lowStockThreshold">) {
  return row.available > 0 && row.available <= row.lowStockThreshold;
}

export function isStockTight(row: Pick<InventoryRow, "available" | "lowStockThreshold">) {
  return isStockOut(row) || isStockLow(row);
}

export async function listInventory(): Promise<InventoryRow[]> {
  const result = await query<{
    id: string;
    product_id: string;
    product_name: string;
    sku: string;
    slug: string;
    is_active: boolean;
    is_demo: boolean;
    variant_id: string | null;
    variant_name: string | null;
    image_url: string | null;
    image_alt: string | null;
    on_hand: string;
    reserved: string;
    low_stock_threshold: number;
  }>(sql`
    SELECT i.id, i.product_id, p.name AS product_name, COALESCE(v.sku, p.sku) AS sku,
            p.slug, p.is_active,
            (COALESCE(v.sku, p.sku) ILIKE 'DEMO-%' OR p.slug ILIKE 'demo-%') AS is_demo,
            i.variant_id, v.name AS variant_name, img.url AS image_url, img.alt AS image_alt,
            i.on_hand::text, i.reserved::text, i.low_stock_threshold
     FROM inventory i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN product_variants v ON v.id = i.variant_id
     LEFT JOIN LATERAL (
       SELECT pi.url, pi.alt FROM product_images pi
       WHERE pi.product_id = p.id
       ORDER BY pi.is_primary DESC, pi.sort_order ASC
       LIMIT 1
     ) img ON TRUE
     WHERE p.archived_at IS NULL
     ORDER BY p.name, v.name NULLS FIRST
  `);
  return result.rows.map((row) => ({
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    sku: row.sku,
    slug: row.slug,
    isActive: row.is_active,
    isDemo: row.is_demo,
    variantId: row.variant_id,
    variantName: row.variant_name,
    imageUrl: row.image_url,
    imageAlt: row.image_alt,
    onHand: Number(row.on_hand),
    reserved: Number(row.reserved),
    available: Number(row.on_hand) - Number(row.reserved),
    lowStockThreshold: row.low_stock_threshold,
  }));
}

export async function countStockGlance(): Promise<{
  work: number;
  low: number;
  out: number;
  items: number;
}> {
  const result = await query<{
    work: string;
    low: string;
    out: string;
    items: string;
  }>(sql`
    SELECT
      count(*) FILTER (
        WHERE NOT is_demo AND (
          on_hand - reserved <= 0
          OR (on_hand - reserved > 0 AND on_hand - reserved <= low_stock_threshold)
        )
      )::text AS work,
      count(*) FILTER (
        WHERE NOT is_demo AND on_hand - reserved > 0 AND on_hand - reserved <= low_stock_threshold
      )::text AS low,
      count(*) FILTER (WHERE NOT is_demo AND on_hand - reserved <= 0)::text AS out,
      count(*) FILTER (WHERE NOT is_demo)::text AS items
     FROM (
       SELECT i.on_hand, i.reserved, i.low_stock_threshold,
              (COALESCE(v.sku, p.sku) ILIKE 'DEMO-%' OR p.slug ILIKE 'demo-%') AS is_demo
        FROM inventory i
        JOIN products p ON p.id = i.product_id
        LEFT JOIN product_variants v ON v.id = i.variant_id
        WHERE p.archived_at IS NULL
     ) s
  `);
  const row = result.rows[0];
  return {
    work: Number(row?.work ?? 0),
    low: Number(row?.low ?? 0),
    out: Number(row?.out ?? 0),
    items: Number(row?.items ?? 0),
  };
}

export type StockSource =
  | "sale"
  | "adjustment"
  | "reservation"
  | "reservation_release"
  | "restock"
  | "pos_sale"
  | "wholesale_sale"
  | "return"
  | "damaged"
  | "reversal"
  | "stock_count";

/** Ledger sources that take goods off the shelf for an order, or put them back. */
const ORDER_SHELF_SOURCES = ["sale", "pos_sale", "wholesale_sale", "restock", "return"];

export class StockShortError extends Error {
  constructor(readonly shortages: { sku: string; wanted: number; available: number }[] = []) {
    super("Insufficient stock");
    this.name = "StockShortError";
  }
}

/**
 * The one place stock numbers change. The row must already be locked by the caller's transaction.
 * Database checks still refuse negative stock or more reserved than on hand.
 */
export async function moveStock(
  db: Db,
  input: {
    inventoryId: string;
    deltaOnHand?: number;
    deltaReserved?: number;
    reason: string;
    source: StockSource;
    orderId?: string | null;
    actorUserId?: string | null;
    notes?: string | null;
  },
): Promise<{ onHandBefore: number; onHandAfter: number }> {
  const deltaOnHand = input.deltaOnHand ?? 0;
  const deltaReserved = input.deltaReserved ?? 0;
  const updated = await db.query<{ on_hand: number }>(sql`
    UPDATE inventory
       SET on_hand = on_hand + ${deltaOnHand}, reserved = reserved + ${deltaReserved}, updated_at = now()
     WHERE id = ${input.inventoryId}
     RETURNING on_hand
  `);
  const row = updated.rows[0];
  if (!row) throw new Error("Inventory row not found");
  const onHandAfter = row.on_hand;
  const onHandBefore = onHandAfter - deltaOnHand;
  await db.query(sql`
    INSERT INTO inventory_movements
       (inventory_id, delta_on_hand, delta_reserved, on_hand_before, on_hand_after,
        reason, source, order_id, actor_user_id, notes)
     VALUES (${input.inventoryId}, ${deltaOnHand}, ${deltaReserved}, ${onHandBefore}, ${onHandAfter},
             ${input.reason}, ${input.source}, ${input.orderId ?? null}, ${input.actorUserId ?? null}, ${input.notes ?? null})
  `);
  return { onHandBefore, onHandAfter };
}

/** Sets on-hand to a counted number (never below what is reserved) and logs the difference. */
export async function setOnHand(
  db: Db,
  input: { inventoryId: string; target: number; reason: string; actorUserId: string | null; notes?: string },
): Promise<void> {
  const locked = await db.query<{ on_hand: number; reserved: number }>(
    sql`SELECT on_hand, reserved FROM inventory WHERE id = ${input.inventoryId} FOR UPDATE`,
  );
  const row = locked.rows[0];
  if (!row) throw new Error("Inventory row not found");
  const next = Math.max(Math.floor(input.target), row.reserved, 0);
  if (next === row.on_hand) return;
  await moveStock(db, {
    inventoryId: input.inventoryId,
    deltaOnHand: next - row.on_hand,
    reason: input.reason,
    source: "stock_count",
    actorUserId: input.actorUserId,
    notes: input.notes ?? null,
  });
}

export async function adjustStock(input: {
  inventoryId: string;
  deltaOnHand: number;
  reason: string;
  notes: string;
  actorUserId: string;
  source?: "adjustment" | "restock" | "sale" | "damaged";
}): Promise<void> {
  await withTransaction(async (db) => {
    const locked = await db.query<{ on_hand: number; reserved: number }>(
      sql`SELECT on_hand, reserved FROM inventory WHERE id = ${input.inventoryId} FOR UPDATE`,
    );
    const row = locked.rows[0];
    if (!row) throw new Error("Inventory row not found");
    const next = row.on_hand + input.deltaOnHand;
    if (next < row.reserved) {
      throw new Error("Adjustment would make on-hand lower than reserved stock");
    }
    await moveStock(db, {
      inventoryId: input.inventoryId,
      deltaOnHand: input.deltaOnHand,
      reason: input.reason,
      source: input.source ?? "adjustment",
      actorUserId: input.actorUserId,
      notes: input.notes,
    });
    await writeAuditLog(
      {
        actorUserId: input.actorUserId,
        action: input.source === "sale" ? "inventory.sale" : "inventory.adjust",
        entityType: "inventory",
        entityId: input.inventoryId,
        metadata: { deltaOnHand: input.deltaOnHand, reason: input.reason },
      },
      db,
    );
  });
}

export async function lockAndReserve(
  db: Db,
  input: { productId: string; variantId: string | null; quantity: number; orderId: string },
): Promise<{ inventoryId: string; unitAvailable: number }> {
  const locked = input.variantId
    ? await db.query<{ id: string; on_hand: number; reserved: number }>(
        sql`SELECT id, on_hand, reserved FROM inventory WHERE variant_id = ${input.variantId} FOR UPDATE`,
      )
    : await db.query<{ id: string; on_hand: number; reserved: number }>(sql`
        SELECT id, on_hand, reserved FROM inventory
         WHERE product_id = ${input.productId} AND variant_id IS NULL FOR UPDATE
      `);
  const row = locked.rows[0];
  if (!row) throw new Error("No inventory record for this product");
  const available = row.on_hand - row.reserved;
  if (available < input.quantity) {
    throw new StockShortError();
  }
  await moveStock(db, {
    inventoryId: row.id,
    deltaReserved: input.quantity,
    reason: "Checkout reservation",
    source: "reservation",
    orderId: input.orderId,
  });
  return { inventoryId: row.id, unitAvailable: available };
}

/** Stock rows are always locked in id order, so two sales never wait on each other. */
export async function lockStockForLines(db: Db, lines: { productId: string; variantId: string | null }[]) {
  if (lines.length === 0) return;
  await db.query(sql`
    SELECT i.id FROM inventory i
      JOIN unnest(${lines.map((line) => line.productId)}::uuid[], ${lines.map((line) => line.variantId)}::uuid[])
        AS l(product_id, variant_id)
        ON (l.variant_id IS NOT NULL AND i.variant_id = l.variant_id)
        OR (l.variant_id IS NULL AND i.product_id = l.product_id AND i.variant_id IS NULL)
     ORDER BY i.id
     FOR UPDATE OF i
  `);
}

/** Net reserved and sold units per stock row for one order, read from the movement ledger. */
async function orderStockLedger(db: Db, orderId: string) {
  const result = await db.query<{ inventory_id: string; reserved: string; sold: string }>(sql`
    SELECT m.inventory_id,
           COALESCE(sum(m.delta_reserved), 0)::text AS reserved,
           COALESCE(-sum(m.delta_on_hand) FILTER (WHERE m.source = ANY(${ORDER_SHELF_SOURCES}::text[])), 0)::text AS sold
      FROM inventory_movements m
     WHERE m.order_id = ${orderId}
     GROUP BY m.inventory_id
     ORDER BY m.inventory_id
  `);
  return result.rows.map((row) => ({
    inventoryId: row.inventory_id,
    reserved: Number(row.reserved),
    sold: Number(row.sold),
  }));
}

async function lockRows(db: Db, ids: string[]) {
  if (ids.length === 0) return;
  await db.query(sql`SELECT id FROM inventory WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
}

export async function orderHoldsAllStock(db: Db, orderId: string): Promise<boolean> {
  const ledger = await orderStockLedger(db, orderId);
  const items = await db.query<{ quantity: string }>(
    sql`SELECT COALESCE(sum(quantity), 0)::text AS quantity FROM order_items WHERE order_id = ${orderId}`,
  );
  return ledger.reduce((sum, row) => sum + row.reserved, 0) === Number(items.rows[0]?.quantity ?? 0);
}

/** Turns this order's reservation into a sale. Runs once per order: the ledger says what is still held. */
export async function convertReservationToSale(
  db: Db,
  input: { orderId: string },
): Promise<void> {
  if (!(await orderHoldsAllStock(db, input.orderId))) {
    throw new Error("This order no longer holds its stock. Reserve it again before marking it sold.");
  }
  const ledger = (await orderStockLedger(db, input.orderId)).filter((row) => row.reserved > 0);
  await lockRows(db, ledger.map((row) => row.inventoryId));
  for (const row of ledger) {
    await moveStock(db, {
      inventoryId: row.inventoryId,
      deltaOnHand: -row.reserved,
      deltaReserved: -row.reserved,
      reason: "Paid order",
      source: "sale",
      orderId: input.orderId,
    });
  }
}

/**
 * Takes an order's lines straight off the shelf (POS and wholesale). This is the only stock step
 * for those orders, and it runs once: a second call for the same order does nothing.
 */
export async function sellOrderLines(
  db: Db,
  input: { orderId: string; source: "pos_sale" | "wholesale_sale"; actorUserId: string | null },
): Promise<void> {
  const before = await orderStockLedger(db, input.orderId);
  if (before.some((row) => row.sold > 0 || row.reserved > 0)) return;

  const lines = await db.query<{ inventory_id: string | null; sku: string; quantity: string }>(sql`
    SELECT i.id AS inventory_id, min(oi.sku) AS sku, sum(oi.quantity)::text AS quantity
      FROM order_items oi
      LEFT JOIN inventory i
        ON (oi.variant_id IS NOT NULL AND i.variant_id = oi.variant_id)
        OR (oi.variant_id IS NULL AND i.product_id = oi.product_id AND i.variant_id IS NULL)
     WHERE oi.order_id = ${input.orderId}
     GROUP BY i.id
     ORDER BY i.id
  `);
  const missing = lines.rows.find((row) => !row.inventory_id);
  if (missing) throw new Error(`No stock record for ${missing.sku}`);

  const ids = lines.rows.map((row) => row.inventory_id as string);
  const locked = await db.query<{ id: string; on_hand: number; reserved: number }>(
    sql`SELECT id, on_hand, reserved FROM inventory WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`,
  );
  const byId = new Map(locked.rows.map((row) => [row.id, row]));
  const shortages = lines.rows
    .map((row) => {
      const stock = byId.get(row.inventory_id as string);
      const available = stock ? stock.on_hand - stock.reserved : 0;
      return { sku: row.sku, wanted: Number(row.quantity), available };
    })
    .filter((row) => row.wanted > row.available);
  if (shortages.length > 0) throw new StockShortError(shortages);

  for (const row of lines.rows) {
    await moveStock(db, {
      inventoryId: row.inventory_id as string,
      deltaOnHand: -Number(row.quantity),
      reason: input.source === "wholesale_sale" ? "Wholesale sale" : "Shop sale",
      source: input.source,
      orderId: input.orderId,
      actorUserId: input.actorUserId,
    });
  }
}

/** Puts back only what this order actually took off the shelf. */
export async function restockPaidOrder(
  db: Db,
  input: { orderId: string; reason?: string; actorUserId?: string | null },
): Promise<void> {
  const ledger = (await orderStockLedger(db, input.orderId)).filter((row) => row.sold > 0);
  await lockRows(db, ledger.map((row) => row.inventoryId));
  for (const row of ledger) {
    await moveStock(db, {
      inventoryId: row.inventoryId,
      deltaOnHand: row.sold,
      reason: input.reason ?? "Refund restock",
      source: "restock",
      orderId: input.orderId,
      actorUserId: input.actorUserId ?? null,
    });
  }
}

/** Frees whatever this order still holds. Safe to call twice. */
export async function releaseReservation(
  db: Db,
  input: { orderId: string },
): Promise<void> {
  const ledger = (await orderStockLedger(db, input.orderId)).filter((row) => row.reserved > 0);
  if (ledger.length === 0) return;
  const locked = await db.query<{ id: string; reserved: number }>(sql`
    SELECT id, reserved FROM inventory WHERE id = ANY(${ledger.map((row) => row.inventoryId)}::uuid[]) ORDER BY id FOR UPDATE
  `);
  const heldNow = new Map(locked.rows.map((row) => [row.id, row.reserved]));
  for (const row of ledger) {
    const release = Math.min(row.reserved, heldNow.get(row.inventoryId) ?? 0);
    if (release <= 0) continue;
    await moveStock(db, {
      inventoryId: row.inventoryId,
      deltaReserved: -release,
      reason: "Reservation released",
      source: "reservation_release",
      orderId: input.orderId,
    });
  }
}

/** Reserves an order's lines again, e.g. when money arrives after the order expired. */
export async function reserveOrderLines(db: Db, input: { orderId: string }): Promise<void> {
  const items = await db.query<{ product_id: string; variant_id: string | null; quantity: number }>(
    sql`SELECT product_id, variant_id, quantity FROM order_items WHERE order_id = ${input.orderId}`,
  );
  const lines = items.rows.map((row) => ({ productId: row.product_id, variantId: row.variant_id, quantity: row.quantity }));
  await lockStockForLines(db, lines);
  for (const line of lines) {
    await lockAndReserve(db, { ...line, orderId: input.orderId });
  }
}

export type CsvImportResult = {
  updated: { sku: string; from: number; to: number }[];
  skipped: string[];
  errors: string[];
};

export async function applyInventoryCsv(input: {
  rows: { line: number; sku: string; restock: number | null; onHand: number | null }[];
  actorUserId: string;
}): Promise<CsvImportResult> {
  const updated: CsvImportResult["updated"] = [];
  const skipped: string[] = [];
  const errors: string[] = [];
  const seen = new Map<string, (typeof input.rows)[number]>();
  for (const row of input.rows) {
    seen.set(row.sku.trim().toLowerCase(), row);
  }

  await withTransaction(async (db) => {
    for (const row of seen.values()) {
      const match = await db.query<{ id: string; on_hand: number; reserved: number; sku: string }>(sql`
        SELECT i.id, i.on_hand, i.reserved, COALESCE(v.sku, p.sku) AS sku
         FROM inventory i
         JOIN products p ON p.id = i.product_id
         LEFT JOIN product_variants v ON v.id = i.variant_id
         WHERE p.archived_at IS NULL AND lower(COALESCE(v.sku, p.sku)) = lower(${row.sku})
         FOR UPDATE OF i
      `);
      const current = match.rows[0];
      if (!current) {
        skipped.push(row.sku);
        continue;
      }
      let next = current.on_hand;
      let reason = "CSV restock";
      if (row.restock != null && row.restock > 0) {
        next = current.on_hand + row.restock;
        reason = "CSV restock";
      } else if (row.onHand != null) {
        next = row.onHand;
        reason = "CSV set on-hand";
      } else {
        continue;
      }
      if (next === current.on_hand) continue;
      if (next < current.reserved) {
        errors.push(
          `${current.sku}: cannot set on-hand to ${next} while ${current.reserved} are reserved.`,
        );
        continue;
      }
      await moveStock(db, {
        inventoryId: current.id,
        deltaOnHand: next - current.on_hand,
        reason,
        source: "restock",
        actorUserId: input.actorUserId,
        notes: `CSV line ${row.line}`,
      });
      await writeAuditLog(
        {
          actorUserId: input.actorUserId,
          action: "inventory.csv",
          entityType: "inventory",
          entityId: current.id,
          metadata: { sku: current.sku, from: current.on_hand, to: next },
        },
        db,
      );
      updated.push({ sku: current.sku, from: current.on_hand, to: next });
    }
  });

  return { updated, skipped, errors };
}

export type StockMovement = {
  id: string;
  inventoryId: string;
  productName: string;
  sku: string;
  deltaOnHand: number;
  deltaReserved: number;
  onHandBefore: number | null;
  onHandAfter: number | null;
  reason: string;
  source: string;
  notes: string | null;
  orderId: string | null;
  actorName: string | null;
  createdAt: string;
};

function mapMovement(row: {
  id: string;
  inventory_id: string;
  product_name: string;
  sku: string;
  delta_on_hand: number;
  delta_reserved: number;
  on_hand_before: number | null;
  on_hand_after: number | null;
  reason: string;
  source: string;
  notes: string | null;
  order_id: string | null;
  actor_name: string | null;
  created_at: Date;
}): StockMovement {
  return {
    id: row.id,
    inventoryId: row.inventory_id,
    productName: row.product_name,
    sku: row.sku,
    deltaOnHand: row.delta_on_hand,
    deltaReserved: row.delta_reserved,
    onHandBefore: row.on_hand_before,
    onHandAfter: row.on_hand_after,
    reason: row.reason,
    source: row.source,
    notes: row.notes,
    orderId: row.order_id,
    actorName: row.actor_name,
    createdAt: row.created_at.toISOString(),
  };
}

const MOVEMENT_SELECT = sql`
  SELECT m.id::text, m.inventory_id, p.name AS product_name, COALESCE(v.sku, p.sku) AS sku,
         m.delta_on_hand, m.delta_reserved, m.on_hand_before, m.on_hand_after, m.reason, m.source, m.notes,
         m.order_id, u.full_name AS actor_name, m.created_at
    FROM inventory_movements m
    JOIN inventory i ON i.id = m.inventory_id
    JOIN products p ON p.id = i.product_id
    LEFT JOIN product_variants v ON v.id = i.variant_id
    LEFT JOIN users u ON u.id = m.actor_user_id
`;

export async function listMovements(inventoryId: string): Promise<StockMovement[]> {
  const result = await query<{
    id: string;
    inventory_id: string;
    product_name: string;
    sku: string;
    delta_on_hand: number;
    delta_reserved: number;
    on_hand_before: number | null;
    on_hand_after: number | null;
    reason: string;
    source: string;
    notes: string | null;
    order_id: string | null;
    actor_name: string | null;
    created_at: Date;
  }>(sql`
    ${MOVEMENT_SELECT}
     WHERE m.inventory_id = ${inventoryId}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT 80
  `);
  return result.rows.map(mapMovement);
}

export async function listRecentMovements(limit = 12): Promise<StockMovement[]> {
  const result = await query<{
    id: string;
    inventory_id: string;
    product_name: string;
    sku: string;
    delta_on_hand: number;
    delta_reserved: number;
    on_hand_before: number | null;
    on_hand_after: number | null;
    reason: string;
    source: string;
    notes: string | null;
    order_id: string | null;
    actor_name: string | null;
    created_at: Date;
  }>(sql`
    ${MOVEMENT_SELECT}
     ORDER BY m.created_at DESC, m.id DESC
     LIMIT ${Math.min(Math.max(limit, 1), 40)}
  `);
  return result.rows.map(mapMovement);
}
