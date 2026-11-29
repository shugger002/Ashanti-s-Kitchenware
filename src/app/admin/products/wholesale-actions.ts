"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { saveWholesaleSettings, TierValidationError } from "@/server/wholesale/tiers";
import { isUuid } from "@/lib/utils";

function optionalNumber(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : Number.NaN;
}

export async function saveWholesaleAction(formData: FormData) {
  const user = await requirePermission("products.write");
  const productId = String(formData.get("productId") ?? "");
  if (!isUuid(productId)) redirect("/admin/products");

  const ids = formData.getAll("tierId").map(String);
  const mins = formData.getAll("tierMin").map(optionalNumber);
  const maxes = formData.getAll("tierMax").map(optionalNumber);
  const prices = formData.getAll("tierPrice").map(optionalNumber);
  const tiers = mins
    .map((minQty, index) => ({
      id: isUuid(ids[index] ?? "") ? ids[index] : undefined,
      minQty: minQty ?? Number.NaN,
      maxQty: maxes[index] ?? null,
      unitPrice: prices[index] ?? Number.NaN,
      isActive: true,
    }))
    .filter((tier, index) => !(mins[index] == null && maxes[index] == null && prices[index] == null));

  let failure = "";
  try {
    await saveWholesaleSettings(
      {
        productId,
        costPrice: optionalNumber(formData.get("costPrice")),
        wholesaleEnabled: formData.get("wholesaleEnabled") === "on",
        wholesaleMinQty: optionalNumber(formData.get("wholesaleMinQty")),
        unitLabel: String(formData.get("unitLabel") ?? "piece"),
        tiers,
      },
      user.id,
    );
  } catch (error) {
    if (error instanceof TierValidationError) failure = error.message;
    else if ((error as { code?: string }).code === "23P01") failure = "Two tiers cover the same quantity.";
    else throw error;
  }
  const back = `/admin/products/${productId}`;
  if (failure) redirect(`${back}?wholesaleError=${encodeURIComponent(failure)}#wholesale`);
  revalidatePath(back);
  redirect(`${back}?wholesaleSaved=1#wholesale`);
}
