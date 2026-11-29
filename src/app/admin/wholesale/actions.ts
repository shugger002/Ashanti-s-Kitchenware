"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { getOpenShift } from "@/server/pos/shifts";
import {
  createWholesaleCustomer,
  recordCustomerPayment,
  reverseCustomerPayment,
  updateCreditTerms,
  updateWholesaleCustomer,
  type CustomerInput,
} from "@/server/wholesale/customers";
import { CreditError } from "@/lib/wholesale-credit";
import { isUuid } from "@/lib/utils";

function text(formData: FormData, name: string) {
  return String(formData.get(name) ?? "");
}

function number(formData: FormData, name: string) {
  const value = text(formData, name).trim();
  return value ? Number(value) : Number.NaN;
}

function customerFields(formData: FormData): CustomerInput {
  return {
    businessName: text(formData, "businessName"),
    contactName: text(formData, "contactName"),
    phone: text(formData, "phone"),
    email: text(formData, "email"),
    taxId: text(formData, "taxId"),
    addressLine1: text(formData, "addressLine1"),
    city: text(formData, "city"),
    region: text(formData, "region"),
    notes: text(formData, "notes"),
  };
}

function withMessage(path: string, key: string, value: string, hash = "") {
  return `${path}?${key}=${encodeURIComponent(value)}${hash}`;
}

async function attempt(work: () => Promise<void>): Promise<string> {
  try {
    await work();
    return "";
  } catch (error) {
    if (error instanceof CreditError) return error.message;
    throw error;
  }
}

export async function createCustomerAction(formData: FormData) {
  const user = await requirePermission("wholesale.write");
  let id = "";
  const failure = await attempt(async () => {
    id = await createWholesaleCustomer(customerFields(formData), user.id);
  });
  if (failure) redirect(withMessage("/admin/wholesale/new", "error", failure));
  revalidatePath("/admin/wholesale");
  redirect(`/admin/wholesale/${id}?saved=created`);
}

export async function updateCustomerAction(formData: FormData) {
  const user = await requirePermission("wholesale.write");
  const id = text(formData, "customerId");
  if (!isUuid(id)) redirect("/admin/wholesale");
  const back = `/admin/wholesale/${id}`;
  const failure = await attempt(() => updateWholesaleCustomer(id, customerFields(formData), user.id));
  if (failure) redirect(withMessage(back, "detailsError", failure, "#details"));
  revalidatePath(back);
  redirect(`${back}?saved=details#details`);
}

export async function updateCreditAction(formData: FormData) {
  const user = await requirePermission("wholesale.credit");
  const id = text(formData, "customerId");
  if (!isUuid(id)) redirect("/admin/wholesale");
  const back = `/admin/wholesale/${id}`;
  const failure = await attempt(() =>
    updateCreditTerms(
      id,
      {
        creditLimit: number(formData, "creditLimit"),
        paymentTermsDays: number(formData, "paymentTermsDays"),
        status: text(formData, "status"),
        reason: text(formData, "reason"),
      },
      user.id,
    ),
  );
  if (failure) redirect(withMessage(back, "creditError", failure, "#credit"));
  revalidatePath(back);
  revalidatePath("/admin/wholesale");
  redirect(`${back}?saved=credit#credit`);
}

export async function recordPaymentAction(formData: FormData) {
  const user = await requirePermission("payments.capture");
  const id = text(formData, "customerId");
  if (!isUuid(id)) redirect("/admin/wholesale");
  const back = `/admin/wholesale/${id}`;

  const orderIds = formData.getAll("allocOrderId").map(String);
  const amounts = formData.getAll("allocAmount").map((value) => String(value).trim());
  const allocations = orderIds
    .map((orderId, index) => ({ orderId, amount: amounts[index] ? Number(amounts[index]) : 0 }))
    .filter((allocation) => isUuid(allocation.orderId) && allocation.amount !== 0);

  let result = { leftover: 0, duplicate: false };
  const failure = await attempt(async () => {
    result = await recordCustomerPayment(
      {
        customerId: id,
        amount: number(formData, "amount"),
        method: text(formData, "method"),
        reference: text(formData, "reference"),
        note: text(formData, "note"),
        idempotencyKey: text(formData, "idempotencyKey"),
        allocations,
        shiftId: (await getOpenShift(user.id))?.id ?? null,
      },
      user.id,
    );
  });
  if (failure) redirect(withMessage(back, "paymentError", failure, "#payment"));
  revalidatePath(back);
  revalidatePath("/admin/wholesale");
  const saved = result.duplicate ? "duplicate" : result.leftover > 0 ? "payment_credit" : "payment";
  redirect(`${back}?saved=${saved}#payments`);
}

export async function reversePaymentAction(formData: FormData) {
  const user = await requirePermission("wholesale.credit");
  const customerId = text(formData, "customerId");
  if (!isUuid(customerId)) redirect("/admin/wholesale");
  const back = `/admin/wholesale/${customerId}`;
  const failure = await attempt(async () => {
    await reverseCustomerPayment({ paymentId: text(formData, "paymentId"), reason: text(formData, "reason") }, user.id);
  });
  if (failure) redirect(withMessage(back, "paymentsError", failure, "#payments"));
  revalidatePath(back);
  revalidatePath("/admin/wholesale");
  redirect(`${back}?saved=reversed#payments`);
}
