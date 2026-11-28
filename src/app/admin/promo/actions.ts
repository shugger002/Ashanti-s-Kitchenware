"use server";

import { revalidatePath, revalidateTag } from "next/cache";
import { redirect } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { setProductPromo } from "@/server/catalog/admin";

function touchPromo(productId: string) {
  revalidateTag("catalog", { expire: 0 });
  revalidatePath("/admin/promo");
  revalidatePath("/admin/products");
  revalidatePath(`/admin/products/${productId}`);
  revalidatePath("/");
  revalidatePath("/promo");
  revalidatePath("/products");
  revalidatePath("/shop", "layout");
}

export async function setPromoSectionAction(formData: FormData) {
  const user = await requirePermission("products.write");
  const productId = String(formData.get("productId") ?? "");
  const inPromo = formData.get("inPromo") === "1";
  const next = String(formData.get("next") ?? "").trim();
  if (!productId) return;
  await setProductPromo(productId, inPromo, user.id);
  touchPromo(productId);
  if (next.startsWith("/admin/promo")) redirect(next);
}
