import { parseMoney } from "@/lib/money";

export const PAYMENT_METHODS = ["cash", "momo", "bank_transfer", "cheque", "card"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const CUSTOMER_STATUSES = ["active", "on_hold", "blocked"] as const;
export type CustomerStatus = (typeof CUSTOMER_STATUSES)[number];

export function paymentMethodLabel(method: string | null) {
  const labels: Record<string, string> = {
    cash: "Cash",
    momo: "Mobile money",
    bank_transfer: "Bank transfer",
    cheque: "Cheque",
    card: "Card",
    online: "Online",
    manual: "Recorded by staff",
  };
  return method ? (labels[method] ?? method.replaceAll("_", " ")) : "Not recorded";
}

export function customerStatusLabel(status: string) {
  const labels: Record<string, string> = { active: "Active", on_hold: "On hold", blocked: "Blocked" };
  return labels[status] ?? status;
}

export class CreditError extends Error {}

export type OpenInvoice = {
  orderId: string;
  outstanding: number;
  dueDate: string | null;
  createdAt: string;
};

export type Allocation = { orderId: string; amount: number };

function cents(value: number) {
  return Math.round(value * 100);
}

/** Oldest due date first; invoices without a due date go after dated ones, oldest first. */
export function sortForPayment(invoices: OpenInvoice[]): OpenInvoice[] {
  return [...invoices].sort((a, b) => {
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });
}

/**
 * Splits a payment over open invoices. With `chosen`, staff picked the amount per invoice;
 * otherwise the oldest invoices are paid first. Money left over stays on the account as credit.
 */
export function planAllocation(
  amount: number,
  invoices: OpenInvoice[],
  chosen?: Allocation[],
): { allocations: Allocation[]; leftover: number } {
  if (!Number.isFinite(amount) || amount <= 0) throw new CreditError("Enter an amount above zero.");
  let remaining = cents(amount);
  const byId = new Map(invoices.map((invoice) => [invoice.orderId, invoice]));
  const allocations: Allocation[] = [];

  if (chosen && chosen.length > 0) {
    const seen = new Set<string>();
    for (const pick of chosen) {
      if (!Number.isFinite(pick.amount) || pick.amount < 0) {
        throw new CreditError("Invoice amounts cannot be negative.");
      }
      const share = cents(pick.amount);
      if (share === 0) continue;
      if (seen.has(pick.orderId)) throw new CreditError("The same invoice is listed twice.");
      seen.add(pick.orderId);
      const invoice = byId.get(pick.orderId);
      if (!invoice) throw new CreditError("One of the invoices is already paid or no longer open.");
      if (share > cents(invoice.outstanding)) {
        throw new CreditError("An invoice amount is more than that invoice still owes.");
      }
      if (share > remaining) throw new CreditError("The invoice amounts add up to more than the payment.");
      remaining -= share;
      allocations.push({ orderId: pick.orderId, amount: share / 100 });
    }
  } else {
    for (const invoice of sortForPayment(invoices)) {
      if (remaining === 0) break;
      const share = Math.min(remaining, cents(invoice.outstanding));
      if (share <= 0) continue;
      remaining -= share;
      allocations.push({ orderId: invoice.orderId, amount: share / 100 });
    }
  }
  return { allocations, leftover: remaining / 100 };
}

export function amountOutstanding(total: number, amountPaid: number, returnedValue = 0) {
  return Math.max(0, (cents(total) - cents(returnedValue) - cents(amountPaid)) / 100);
}

export function paymentStatusFor(
  total: number,
  amountPaid: number,
  returnedValue = 0,
): "unpaid" | "partially_paid" | "paid" {
  const bill = Math.max(0, cents(total) - cents(returnedValue));
  if (cents(amountPaid) >= bill) return "paid";
  return cents(amountPaid) > 0 ? "partially_paid" : "unpaid";
}

export type CreditProblem = "blocked" | "on_hold" | "no_credit" | "over_limit" | "overdue";

export type CreditCheck = {
  creditLimit: number;
  outstanding: number;
  available: number;
  problems: CreditProblem[];
  ok: boolean;
};

/**
 * Whether a customer may take `newAmount` more on credit. Cash sales never need this check.
 * Problems other than "blocked" can later be overridden by a manager approval.
 */
export function checkCredit(input: {
  status: string;
  creditLimit: number;
  outstanding: number;
  unappliedCredit?: number;
  overdueCount: number;
  newAmount: number;
}): CreditCheck {
  const creditLimit = parseMoney(input.creditLimit);
  const net = cents(input.outstanding) - cents(input.unappliedCredit ?? 0);
  const after = net + cents(input.newAmount);
  const available = Math.max(0, cents(creditLimit) - net) / 100;
  const problems: CreditProblem[] = [];
  if (input.status === "blocked") problems.push("blocked");
  if (cents(input.newAmount) > 0 && after > 0) {
    if (input.status === "on_hold") problems.push("on_hold");
    if (cents(creditLimit) === 0) problems.push("no_credit");
    else if (after > cents(creditLimit)) problems.push("over_limit");
    if (input.overdueCount > 0) problems.push("overdue");
  }
  return { creditLimit, outstanding: Math.max(0, net) / 100, available, problems, ok: problems.length === 0 };
}

export function creditProblemText(problem: CreditProblem, available: number) {
  switch (problem) {
    case "blocked":
      return "This customer is blocked. Sell for cash only after the owner unblocks them.";
    case "on_hold":
      return "This customer is on hold. Take full payment now; no new credit until a manager takes them off hold.";
    case "no_credit":
      return "This customer has no credit limit. Take full payment now.";
    case "over_limit":
      return `This goes over the credit limit. They can take GH₵${available.toFixed(2)} more on credit.`;
    case "overdue":
      return "This customer has an overdue invoice. Collect it before giving more credit.";
  }
}

/** Due date as YYYY-MM-DD in Accra (UTC), `days` after `from`. */
export function dueDateFrom(from: Date, days: number): string | null {
  if (days <= 0) return null;
  const due = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate() + days));
  return due.toISOString().slice(0, 10);
}

export function normalizeGhanaPhone(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  let local = digits;
  if (digits.startsWith("233") && digits.length === 12) local = `0${digits.slice(3)}`;
  else if (digits.length === 9) local = `0${digits}`;
  return /^0\d{9}$/.test(local) ? local : null;
}
