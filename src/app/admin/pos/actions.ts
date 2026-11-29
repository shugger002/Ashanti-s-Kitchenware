"use server";

import { revalidatePath } from "next/cache";
import { readSessionUser } from "@/server/auth/session";
import { hasPermission } from "@/server/auth/types";
import { createTillSale, TillError, type TillSale, type TillSaleInput } from "@/server/pos/sale";

export type TillResult = { ok: true; sale: TillSale } | { ok: false; error: string };

export async function completeTillSaleAction(input: TillSaleInput): Promise<TillResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: "You have been signed out. Sign in again to keep selling." };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot sell at the till." };
  try {
    const sale = await createTillSale(input, user.id);
    revalidatePath("/admin/pos");
    return { ok: true, sale };
  } catch (error) {
    if (error instanceof TillError) return { ok: false, error: error.message };
    console.error("till sale failed", error instanceof Error ? error.message : "unknown error");
    return { ok: false, error: "The sale did not go through. Nothing was saved and no stock was taken. Try again." };
  }
}
