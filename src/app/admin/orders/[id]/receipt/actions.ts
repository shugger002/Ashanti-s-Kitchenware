"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { ensureReceiptToken, ReceiptLinkError } from "@/server/receipts/service";

export async function createReceiptLinkAction(formData: FormData) {
  const user = await requirePermission("orders.write");
  const orderId = String(formData.get("orderId") ?? "");
  const paper = String(formData.get("paper") ?? "");
  let error = "";
  try {
    await ensureReceiptToken(orderId, user.id);
  } catch (caught) {
    if (!(caught instanceof ReceiptLinkError)) throw caught;
    error = caught.message;
  }
  revalidatePath(`/admin/orders/${orderId}`);
  const query = new URLSearchParams();
  if (paper) query.set("paper", paper);
  if (error) query.set("error", error);
  const suffix = query.size > 0 ? `?${query}` : "";
  redirect(`/admin/orders/${orderId}/receipt${suffix}`);
}
