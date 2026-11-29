"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { z } from "zod";
import { requirePermission } from "@/server/auth/authorize";
import { adjustStock } from "@/server/inventory/service";
import { runInventoryCsvImport } from "@/server/inventory/import-file";
import type { InventoryCsvResult } from "@/lib/desk-import";
import { query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { sendLowStockDigest } from "@/server/notifications/low-stock";
import { redirect } from "next/navigation";

function touchStock() {
  revalidateTag("catalog", { expire: 0 });
  revalidatePath("/admin/inventory");
  revalidatePath("/admin");
  revalidatePath("/admin/products");
  revalidatePath("/");
  revalidatePath("/products");
  revalidatePath("/shop", "layout");
}

const soldInShopSchema = z.object({
  inventoryId: z.string().uuid(),
  qty: z.coerce.number().int().min(1).max(99),
});

export async function restockAction(formData: FormData) {
  const user = await requirePermission("inventory.write");
  const qty = Math.max(0, Number(formData.get("qty")));
  if (qty <= 0) return;
  await adjustStock({
    inventoryId: String(formData.get("inventoryId")),
    deltaOnHand: qty,
    reason: "Restock",
    notes: String(formData.get("notes") ?? ""),
    actorUserId: user.id,
    source: "restock",
  });
  touchStock();
}

export async function soldInShopAction(formData: FormData) {
  const user = await requirePermission("inventory.write");
  const parsed = soldInShopSchema.safeParse({
    inventoryId: formData.get("inventoryId"),
    qty: formData.get("qty") ?? 1,
  });
  if (!parsed.success) return;
  const row = await query<{ sku: string }>(sql`
    SELECT COALESCE(v.sku, p.sku) AS sku
     FROM inventory i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN product_variants v ON v.id = i.variant_id
     WHERE i.id = ${parsed.data.inventoryId}
  `);
  const sku = row.rows[0]?.sku ?? "";
  if (!sku || sku.toUpperCase().startsWith("DEMO-")) return;
  try {
    await adjustStock({
      inventoryId: parsed.data.inventoryId,
      deltaOnHand: -parsed.data.qty,
      reason: "Sold in shop",
      notes: "",
      actorUserId: user.id,
      source: "sale",
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("reserved")) {
      throw new Error("That many are not free to sell. Some may sit in unpaid website orders.");
    }
    throw error;
  }
  touchStock();
}

function stockBack(formData: FormData, inventoryId: string) {
  return formData.get("back") === "history" ? `/admin/inventory/${inventoryId}` : "/admin/inventory";
}

export async function adjustStockAction(formData: FormData) {
  const user = await requirePermission("inventory.write");
  const inventoryId = String(formData.get("inventoryId") ?? "");
  const reason = String(formData.get("reason") ?? "").trim();
  const delta = Number(formData.get("delta"));
  const back = stockBack(formData, inventoryId);
  if (reason.length < 3) redirect(`${back}?error=` + encodeURIComponent("Say why the count is changing."));
  if (!Number.isFinite(delta) || delta === 0) redirect(`${back}?error=` + encodeURIComponent("Enter how many to add or remove."));
  try {
    await adjustStock({
      inventoryId,
      deltaOnHand: delta,
      reason,
      notes: String(formData.get("notes") ?? ""),
      actorUserId: user.id,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The count was not changed.";
    redirect(`${back}?error=` + encodeURIComponent(message));
  }
  touchStock();
}

export async function damageStockAction(formData: FormData) {
  const user = await requirePermission("inventory.write");
  const inventoryId = String(formData.get("inventoryId") ?? "");
  const reason = String(formData.get("reason") ?? "").trim();
  const qty = Math.floor(Number(formData.get("qty")));
  const back = `/admin/inventory/${inventoryId}`;
  if (reason.length < 3) redirect(`${back}?error=` + encodeURIComponent("Say why these pieces are damaged."));
  if (!Number.isFinite(qty) || qty < 1) redirect(`${back}?error=` + encodeURIComponent("Enter how many are damaged."));
  try {
    await adjustStock({
      inventoryId,
      deltaOnHand: -qty,
      reason,
      notes: "",
      actorUserId: user.id,
      source: "damaged",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The damaged pieces were not recorded.";
    redirect(`${back}?error=` + encodeURIComponent(message));
  }
  touchStock();
  revalidatePath(back);
}

export type InventoryCsvState = InventoryCsvResult | null;

export async function importInventoryCsv(
  _prev: InventoryCsvState,
  formData: FormData,
): Promise<InventoryCsvResult> {
  try {
    const user = await requirePermission("inventory.write");
    return await runInventoryCsvImport(formData, user);
  } catch (error) {
    const digest = typeof error === "object" && error && "digest" in error ? String((error as { digest?: string }).digest) : "";
    if (digest.startsWith("NEXT_REDIRECT") || digest.startsWith("NEXT_NOT_FOUND")) throw error;
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Could not import that file.",
      updated: [],
      skipped: [],
      errors: [],
    };
  }
}

export async function sendLowStockAlertAction() {
  await requirePermission("inventory.write");
  const result = await sendLowStockDigest({ force: true });
  redirect(result.sent ? "/admin/inventory?alert=sent" : `/admin/inventory?alert=fail`);
}
