"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { addOrderNote, transitionOrder } from "@/server/orders/service";
import { createReturn, quoteReturn, ReturnError, type ReturnLineInput } from "@/server/orders/returns";
import { recordManualPayment } from "@/server/checkout/service";
import { confirmAdminPassword } from "@/server/ops/reauth";
import { ApprovalError, grantApproval } from "@/server/pos/approvals";
import { ShiftError } from "@/server/pos/shifts";
import { clientIp } from "@/server/http/client-ip";

function touchOrders(orderId: string) {
  revalidatePath("/admin/orders");
  revalidatePath("/admin");
  revalidatePath(`/admin/orders/${orderId}`);
  revalidatePath("/admin/pack");
}

export async function transitionOrderAction(formData: FormData) {
  const toStatus = String(formData.get("toStatus"));
  const actor =
    toStatus === "refunded" ? await requirePermission("payments.capture") : await requirePermission("orders.write");
  const orderId = String(formData.get("orderId"));
  if (toStatus === "refunded" || toStatus === "cancelled") {
    const password = String(formData.get("confirmPassword") ?? "");
    if (!(await confirmAdminPassword(actor.id, password))) {
      redirect(`/admin/orders/${orderId}?error=` + encodeURIComponent("Enter your admin password to cancel or refund."));
    }
  }
  let failure = "";
  try {
    await transitionOrder({
      orderId,
      toStatus,
      actorUserId: actor.id,
      note: String(formData.get("note") ?? ""),
      trackingNumber: String(formData.get("trackingNumber") || "") || undefined,
    });
  } catch (error) {
    failure = error instanceof Error ? error.message : "That step did not go through.";
  }
  if (failure) redirect(`/admin/orders/${orderId}?error=` + encodeURIComponent(failure));
  touchOrders(orderId);
}

export async function createReturnAction(formData: FormData) {
  const actor = await requirePermission("orders.write");
  const orderId = String(formData.get("orderId") ?? "");
  const refundMethod = String(formData.get("refundMethod") ?? "");
  const reason = String(formData.get("reason") ?? "");
  const idempotencyKey = String(formData.get("idempotencyKey") ?? "");
  const lines: ReturnLineInput[] = [];
  for (const [name, value] of formData.entries()) {
    if (!name.startsWith("qty:")) continue;
    const quantity = Math.floor(Number(value));
    if (!(quantity > 0)) continue;
    const orderItemId = name.slice(4);
    const condition = String(formData.get(`cond:${orderItemId}`) ?? "");
    lines.push({ orderItemId, quantity, condition: condition === "damaged" ? "damaged" : "restock" });
  }
  const canRefund = hasPermission(actor.roles, "payments.capture") || hasPermission(actor.roles, "pos.approve");
  let failure = "";
  try {
    if (canRefund && !(await confirmAdminPassword(actor.id, String(formData.get("confirmPassword") ?? "")))) {
      throw new ReturnError("Enter your password to record this return.");
    }
    const quote = await quoteReturn(orderId, lines, refundMethod);
    let approvalId: string | null = null;
    if (!canRefund && (quote.cashRefund > 0 || quote.credit > 0)) {
      const grant = await grantApproval({
        kind: "refund",
        reason,
        requestedBy: actor.id,
        email: String(formData.get("managerEmail") ?? ""),
        password: String(formData.get("managerPassword") ?? ""),
        ip: clientIp(await headers()),
        metadata: {
          orderId,
          refundCents: Math.round(quote.cashRefund * 100),
          creditCents: Math.round(quote.credit * 100),
        },
      });
      approvalId = grant.approvalId;
    }
    await createReturn({
      orderId,
      lines,
      reason,
      refundMethod,
      idempotencyKey,
      actorUserId: actor.id,
      canRefund,
      approvalId,
    });
  } catch (error) {
    failure =
      error instanceof ReturnError || error instanceof ApprovalError || error instanceof ShiftError
        ? error.message
        : "The return did not go through. Nothing was changed.";
  }
  if (failure) redirect(`/admin/orders/${orderId}?error=` + encodeURIComponent(failure));
  touchOrders(orderId);
  revalidatePath("/admin/wholesale");
  revalidatePath("/admin/pos/shift");
}

export async function addOrderNoteAction(formData: FormData) {
  const actor = await requirePermission("orders.write");
  const orderId = String(formData.get("orderId"));
  await addOrderNote(orderId, actor.id, String(formData.get("note")));
  touchOrders(orderId);
}

export async function capturePaymentAction(formData: FormData) {
  const actor = await requirePermission("payments.capture");
  const orderId = String(formData.get("orderId"));
  let failure = "";
  try {
    await recordManualPayment({
      orderId,
      providerRef: String(formData.get("providerRef")),
      actorUserId: actor.id,
      note: String(formData.get("note") ?? "Manual capture"),
    });
  } catch (error) {
    failure = error instanceof Error ? error.message : "The payment was not recorded.";
  }
  if (failure) redirect(`/admin/orders/${orderId}?error=` + encodeURIComponent(failure));
  touchOrders(orderId);
}
