"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { readSessionUser } from "@/server/auth/session";
import { hasPermission } from "@/server/auth/types";
import { clientIp } from "@/server/http/client-ip";
import { ApprovalError, APPROVAL_KINDS, grantApproval, type ApprovalKind } from "@/server/pos/approvals";
import { createTillSale, TillError, type TillSale, type TillSaleInput } from "@/server/pos/sale";
import { closeShift, openShift, recordCashMovement, ShiftError } from "@/server/pos/shifts";
import { voidTillSale, VoidError } from "@/server/pos/void";
import { createWholesaleSale, type WholesaleSale, type WholesaleSaleInput } from "@/server/pos/wholesale-sale";

export type TillResult = { ok: true; sale: TillSale } | { ok: false; error: string };
export type WholesaleResult = { ok: true; sale: WholesaleSale } | { ok: false; error: string };
export type ApprovalResult = { ok: true; approvalId: string; approverName: string } | { ok: false; error: string };
export type ShiftResult = { ok: true; message?: string } | { ok: false; error: string };

const SIGNED_OUT = "You have been signed out. Sign in again to keep selling.";

function knownError(error: unknown): string | null {
  if (error instanceof TillError || error instanceof ShiftError || error instanceof ApprovalError || error instanceof VoidError) {
    return error.message;
  }
  return null;
}

export async function completeWholesaleSaleAction(input: WholesaleSaleInput): Promise<WholesaleResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.wholesale")) {
    return { ok: false, error: "Your account cannot make wholesale sales." };
  }
  try {
    const sale = await createWholesaleSale(input, user.id);
    revalidatePath("/admin/pos");
    revalidatePath("/admin/pack");
    revalidatePath("/admin/orders");
    revalidatePath(`/admin/wholesale/${sale.customerId}`);
    return { ok: true, sale };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    console.error("wholesale sale failed", error instanceof Error ? error.message : "unknown error");
    return { ok: false, error: "The sale did not go through. Nothing was saved and no stock was taken. Try again." };
  }
}

export async function completeTillSaleAction(input: TillSaleInput): Promise<TillResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot sell at the till." };
  try {
    const sale = await createTillSale(input, user.id, { canApprove: hasPermission(user.roles, "pos.approve") });
    revalidatePath("/admin/pos");
    return { ok: true, sale };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    console.error("till sale failed", error instanceof Error ? error.message : "unknown error");
    return { ok: false, error: "The sale did not go through. Nothing was saved and no stock was taken. Try again." };
  }
}

export async function requestApprovalAction(input: {
  kind: string;
  reason: string;
  email: string;
  password: string;
  metadata: Record<string, string | number | boolean | null>;
}): Promise<ApprovalResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot use the till." };
  if (!(APPROVAL_KINDS as readonly string[]).includes(input.kind)) return { ok: false, error: "That cannot be approved here." };
  const metadata = Object.fromEntries(
    Object.entries(input.metadata ?? {})
      .slice(0, 12)
      .map(([key, value]) => [key.slice(0, 40), typeof value === "string" ? value.slice(0, 2000) : value]),
  );
  try {
    const grant = await grantApproval({
      kind: input.kind as ApprovalKind,
      reason: input.reason,
      requestedBy: user.id,
      email: input.email,
      password: input.password,
      ip: clientIp(await headers()),
      metadata,
    });
    return { ok: true, ...grant };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    console.error("approval failed", error instanceof Error ? error.message : "unknown error");
    return { ok: false, error: "The approval did not go through. Try again." };
  }
}

export async function openShiftAction(input: { openingFloat: number }): Promise<ShiftResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot use the till." };
  try {
    await openShift(user.id, input.openingFloat);
    revalidatePath("/admin/pos");
    return { ok: true };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    throw error;
  }
}

export async function cashMovementAction(input: {
  shiftId: string;
  kind: string;
  amount: number;
  reason: string;
  approvalId?: string | null;
}): Promise<ShiftResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot use the till." };
  try {
    await recordCashMovement({ ...input, actorUserId: user.id, canApprove: hasPermission(user.roles, "pos.approve") });
    revalidatePath("/admin/pos/shift");
    revalidatePath(`/admin/shifts/${input.shiftId}`);
    return { ok: true };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    throw error;
  }
}

export async function voidSaleAction(input: { orderId: string; reason: string; approvalId?: string | null }): Promise<ShiftResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot use the till." };
  try {
    await voidTillSale({ ...input, actorUserId: user.id, canApprove: hasPermission(user.roles, "pos.approve") });
    revalidatePath("/admin/pos");
    revalidatePath("/admin/pos/shift");
    revalidatePath(`/admin/orders/${input.orderId}`);
    return { ok: true };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    throw error;
  }
}

export async function closeShiftAction(input: { shiftId: string; countedCash: number; notes?: string }): Promise<ShiftResult> {
  const user = await readSessionUser();
  if (!user) return { ok: false, error: SIGNED_OUT };
  if (!hasPermission(user.roles, "pos.sell")) return { ok: false, error: "Your account cannot use the till." };
  try {
    const result = await closeShift({ ...input, actorUserId: user.id, canManage: hasPermission(user.roles, "shifts.manage") });
    revalidatePath("/admin/pos");
    revalidatePath(`/admin/shifts/${input.shiftId}`);
    revalidatePath("/admin/shifts");
    const off = result.variance;
    return {
      ok: true,
      message:
        off === 0
          ? "The drawer matches. Till closed."
          : `Till closed. The drawer is ${off > 0 ? "over" : "short"} by GH₵${Math.abs(off).toFixed(2)}.`,
    };
  } catch (error) {
    const message = knownError(error);
    if (message) return { ok: false, error: message };
    throw error;
  }
}
