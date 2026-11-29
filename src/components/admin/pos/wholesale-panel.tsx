"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { X } from "lucide-react";
import type { TillCustomer } from "@/lib/till";
import type { WholesaleSale } from "@/server/pos/wholesale-sale";
import {
  checkCredit,
  creditProblemText,
  customerStatusLabel,
  PAYMENT_METHODS,
  paymentMethodLabel,
  type PaymentMethod,
} from "@/lib/wholesale-credit";
import { FULFILMENT_LABEL, WHOLESALE_FULFILMENTS, type WholesaleFulfilment } from "@/lib/wholesale-fulfilment";
import { formatGhs } from "@/lib/money";
import { buttonClass } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function formatDay(value: string) {
  return new Intl.DateTimeFormat("en-GH", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${value}T00:00:00Z`),
  );
}

export function WholesaleCustomerPicker({
  customers,
  selected,
  onSelect,
}: {
  customers: TillCustomer[];
  selected: TillCustomer | null;
  onSelect: (customer: TillCustomer | null) => void;
}) {
  const [text, setText] = useState("");
  const matches = useMemo(() => {
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const digits = text.replace(/\D/g, "");
    return customers
      .filter((customer) => {
        if (words.length === 0) return true;
        const haystack = `${customer.businessName} ${customer.contactName}`.toLowerCase();
        return words.every((word) => haystack.includes(word)) || (digits.length >= 3 && customer.phone.includes(digits));
      })
      .slice(0, 8);
  }, [customers, text]);

  if (selected) {
    return (
      <div className="border-b border-border px-4 py-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate font-medium">{selected.businessName}</p>
            <p className="text-xs text-muted">
              {selected.contactName} · {selected.phone}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onSelect(null)}
            className="inline-flex size-9 shrink-0 items-center justify-center text-muted hover:text-foreground"
            aria-label="Change customer"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-2 text-xs">
          <div>
            <dt className="text-muted">Owes</dt>
            <dd className={cn("tabular-nums", selected.overdueCount > 0 && "text-accent")}>
              {formatGhs(selected.owed)}
              {selected.overdueCount > 0 ? " · overdue" : ""}
            </dd>
          </div>
          <div>
            <dt className="text-muted">Credit left</dt>
            <dd className="tabular-nums">{selected.creditLimit > 0 ? formatGhs(selected.creditLeft) : "Cash only"}</dd>
          </div>
        </dl>
        {selected.status !== "active" ? (
          <p className="mt-2 text-xs text-accent">{customerStatusLabel(selected.status)}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="border-b border-border px-4 py-3">
      <label htmlFor="till-customer" className="block text-sm">
        Wholesale customer
      </label>
      <input
        id="till-customer"
        value={text}
        onChange={(event) => setText(event.target.value)}
        autoComplete="off"
        placeholder="Business, contact or phone"
        className="input mt-1 h-11 min-h-11"
      />
      {customers.length === 0 ? (
        <p className="mt-2 text-xs text-muted">
          No wholesale customers yet.{" "}
          <Link href="/admin/wholesale/new" className="text-accent">
            Add one
          </Link>
          .
        </p>
      ) : (
        <ul className="mt-2 max-h-56 divide-y divide-border overflow-y-auto border border-border">
          {matches.map((customer) => (
            <li key={customer.id}>
              <button
                type="button"
                onClick={() => {
                  onSelect(customer);
                  setText("");
                }}
                disabled={customer.status === "blocked"}
                className="flex min-h-12 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50"
              >
                <span className="min-w-0">
                  <span className="block truncate">{customer.businessName}</span>
                  <span className="block text-xs text-muted">{customer.contactName}</span>
                </span>
                <span className="shrink-0 text-right text-xs text-muted">
                  {customer.status === "active" ? (customer.owed > 0 ? `Owes ${formatGhs(customer.owed)}` : "") : customerStatusLabel(customer.status)}
                </span>
              </button>
            </li>
          ))}
          {matches.length === 0 ? <li className="px-3 py-3 text-sm text-muted">No match.</li> : null}
        </ul>
      )}
    </div>
  );
}

export type WholesalePaymentState = {
  paidNow: string;
  method: PaymentMethod;
  tendered: string;
  reference: string;
  fulfilment: WholesaleFulfilment;
  pickupNote: string;
  recipientName: string;
  recipientPhone: string;
  addressLine1: string;
  city: string;
  region: string;
  instructions: string;
  requestedDate: string;
  fee: string;
};

/** What the wholesale payment form would do, and whether the sale may go ahead. */
export function wholesalePlan(customer: TillCustomer | null, total: number, state: WholesalePaymentState) {
  const paidNow = state.paidNow.trim() === "" ? Number.NaN : Number(state.paidNow);
  const validPaid = Number.isFinite(paidNow) && paidNow >= 0 && Math.round(paidNow * 100) <= Math.round(total * 100);
  const onAccount = validPaid ? Math.max(0, Math.round((total - paidNow) * 100) / 100) : 0;
  const credit = customer
    ? checkCredit({
        status: customer.status,
        creditLimit: customer.creditLimit,
        outstanding: customer.owed,
        unappliedCredit: customer.unappliedCredit,
        overdueCount: customer.overdueCount,
        newAmount: onAccount,
      })
    : null;
  const problems = credit ? credit.problems.map((problem) => creditProblemText(problem, credit.available)) : [];
  const tendered = state.tendered.trim() === "" ? paidNow : Number(state.tendered);
  const change = validPaid && state.method === "cash" && Number.isFinite(tendered) ? Math.round((tendered - paidNow) * 100) / 100 : 0;
  let paymentProblem = "";
  if (!validPaid) paymentProblem = "Enter how much they are paying now, from 0 up to the total.";
  else if (paidNow > 0 && state.method === "cash" && change < 0) paymentProblem = "The cash taken is less than the amount paid now.";
  else if (paidNow > 0 && state.method !== "cash" && state.reference.trim().length < 4) {
    paymentProblem = state.method === "cheque" ? "Enter the cheque number." : "Enter the transaction ID or approval code.";
  } else if (state.fulfilment === "delivery") {
    const fee = state.fee.trim() === "" ? 0 : Number(state.fee);
    if (!state.recipientName.trim() || state.recipientPhone.replace(/\D/g, "").length < 9) {
      paymentProblem = "Enter who receives the delivery, and a phone number.";
    } else if (!state.addressLine1.trim() || !state.city.trim()) paymentProblem = "Enter the delivery street and city.";
    else if (!Number.isFinite(fee) || fee < 0) paymentProblem = "Enter the delivery fee, or 0.";
  }
  return { paidNow: validPaid ? paidNow : 0, onAccount, change: Math.max(0, change), problems, paymentProblem };
}

export function WholesalePayment({
  customer,
  total,
  state,
  onChange,
}: {
  customer: TillCustomer | null;
  total: number;
  state: WholesalePaymentState;
  onChange: (next: WholesalePaymentState) => void;
}) {
  const plan = wholesalePlan(customer, total, state);
  const paidNow = Number(state.paidNow);
  const termsDays = customer?.paymentTermsDays ?? 0;
  return (
    <div className="mt-4 space-y-3">
      <label className="block text-sm">
        How the goods go out
        <select
          value={state.fulfilment}
          onChange={(event) => onChange({ ...state, fulfilment: event.target.value as WholesaleFulfilment })}
          className="input mt-1 h-12 min-h-12"
        >
          {WHOLESALE_FULFILMENTS.map((option) => (
            <option key={option} value={option}>
              {FULFILMENT_LABEL[option]}
            </option>
          ))}
        </select>
      </label>
      {state.fulfilment === "pickup" ? (
        <label className="block text-sm">
          Who is collecting, if not the account
          <input
            value={state.pickupNote}
            onChange={(event) => onChange({ ...state, pickupNote: event.target.value })}
            className="input mt-1 h-12 min-h-12"
          />
        </label>
      ) : null}
      {state.fulfilment === "delivery" ? (
        <div className="space-y-3">
          <label className="block text-sm">
            Who receives it
            <input
              value={state.recipientName}
              onChange={(event) => onChange({ ...state, recipientName: event.target.value })}
              className="input mt-1 h-12 min-h-12"
            />
          </label>
          <label className="block text-sm">
            Their phone
            <input
              value={state.recipientPhone}
              onChange={(event) => onChange({ ...state, recipientPhone: event.target.value })}
              inputMode="tel"
              className="input mt-1 h-12 min-h-12"
            />
          </label>
          <label className="block text-sm">
            Street
            <input
              value={state.addressLine1}
              onChange={(event) => onChange({ ...state, addressLine1: event.target.value })}
              className="input mt-1 h-12 min-h-12"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-sm">
              City
              <input
                value={state.city}
                onChange={(event) => onChange({ ...state, city: event.target.value })}
                className="input mt-1 h-12 min-h-12"
              />
            </label>
            <label className="block text-sm">
              Region
              <input
                value={state.region}
                onChange={(event) => onChange({ ...state, region: event.target.value })}
                className="input mt-1 h-12 min-h-12"
              />
            </label>
          </div>
          <label className="block text-sm">
            Delivery date
            <input
              type="date"
              value={state.requestedDate}
              onChange={(event) => onChange({ ...state, requestedDate: event.target.value })}
              className="input mt-1 h-12 min-h-12"
            />
          </label>
          <label className="block text-sm">
            Delivery fee (GH₵)
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0"
              value={state.fee}
              onChange={(event) => onChange({ ...state, fee: event.target.value })}
              className="input mt-1 h-12 min-h-12 tabular-nums"
            />
          </label>
          <label className="block text-sm">
            Instructions
            <input
              value={state.instructions}
              onChange={(event) => onChange({ ...state, instructions: event.target.value })}
              className="input mt-1 h-12 min-h-12"
            />
          </label>
        </div>
      ) : null}
      {state.fulfilment !== "take_now" ? (
        <p className="text-sm text-muted">Stock comes off the shelf now. The pack desk does not take it again.</p>
      ) : null}
      <div>
        <label htmlFor="till-paid-now" className="block text-sm">
          Paying now (GH₵)
        </label>
        <input
          id="till-paid-now"
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          max={total}
          value={state.paidNow}
          onChange={(event) => onChange({ ...state, paidNow: event.target.value })}
          className="input mt-1 h-12 min-h-12 text-lg tabular-nums"
        />
        <div className="mt-2 flex flex-wrap gap-1">
          <button
            type="button"
            onClick={() => onChange({ ...state, paidNow: total.toFixed(2) })}
            className={buttonClass("secondary", "h-10 min-h-10 px-3 text-sm")}
          >
            All now
          </button>
          {customer && customer.creditLimit > 0 ? (
            <button
              type="button"
              onClick={() => onChange({ ...state, paidNow: "0" })}
              className={buttonClass("secondary", "h-10 min-h-10 px-3 text-sm")}
            >
              All on account
            </button>
          ) : null}
        </div>
      </div>

      {plan.onAccount > 0 ? (
        <p className="flex items-baseline justify-between text-sm">
          <span className="text-muted">On account{termsDays > 0 ? `, due in ${termsDays} days` : ", due today"}</span>
          <span className="tabular-nums">{formatGhs(plan.onAccount)}</span>
        </p>
      ) : null}

      {Number.isFinite(paidNow) && paidNow > 0 ? (
        <>
          <label className="block text-sm">
            How they are paying
            <select
              value={state.method}
              onChange={(event) => onChange({ ...state, method: event.target.value as PaymentMethod })}
              className="input mt-1 h-12 min-h-12"
            >
              {PAYMENT_METHODS.map((method) => (
                <option key={method} value={method}>
                  {paymentMethodLabel(method)}
                </option>
              ))}
            </select>
          </label>
          {state.method === "cash" ? (
            <label className="block text-sm">
              Cash taken (GH₵, leave empty if exact)
              <input
                type="number"
                inputMode="decimal"
                step="0.01"
                min="0"
                value={state.tendered}
                onChange={(event) => onChange({ ...state, tendered: event.target.value })}
                className="input mt-1 h-12 min-h-12 tabular-nums"
              />
              {plan.change > 0 ? (
                <span className="mt-1 flex justify-between">
                  <span className="text-muted">Change</span>
                  <span className="tabular-nums">{formatGhs(plan.change)}</span>
                </span>
              ) : null}
            </label>
          ) : (
            <label className="block text-sm">
              {state.method === "cheque" ? "Cheque number" : state.method === "card" ? "Approval code" : "Transaction ID"}
              <input
                value={state.reference}
                onChange={(event) => onChange({ ...state, reference: event.target.value })}
                autoComplete="off"
                className="input mt-1 h-12 min-h-12"
              />
            </label>
          )}
        </>
      ) : null}

      {customer && plan.problems.length > 0 ? (
        <ul className="space-y-1 text-sm text-accent" role="alert">
          {plan.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function WholesaleDone({
  sale,
  onNewSale,
  receipt,
}: {
  sale: WholesaleSale;
  onNewSale: () => void;
  receipt?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 p-5" role="status">
      <p className="text-[11px] uppercase tracking-[0.16em] text-muted">Invoice {sale.invoiceNumber}</p>
      <div>
        <p className="text-sm text-muted">{sale.businessName}</p>
        <p className="font-serif text-5xl tabular-nums">{formatGhs(sale.total)}</p>
        {sale.savings > 0 ? <p className="mt-1 text-sm text-muted">Saved {formatGhs(sale.savings)} on wholesale prices</p> : null}
      </div>
      <dl className="space-y-1 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="text-muted">Paid now{sale.method ? ` · ${paymentMethodLabel(sale.method)}` : ""}</dt>
          <dd className="tabular-nums">{formatGhs(sale.paidNow)}</dd>
        </div>
        {sale.change > 0 ? (
          <div className="flex justify-between gap-3 text-base">
            <dt>Give change</dt>
            <dd className="font-medium tabular-nums">{formatGhs(sale.change)}</dd>
          </div>
        ) : null}
        {sale.onAccount > 0 ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted">On account{sale.dueDate ? `, due ${formatDay(sale.dueDate)}` : ""}</dt>
            <dd className="tabular-nums text-accent">{formatGhs(sale.onAccount)}</dd>
          </div>
        ) : null}
      </dl>
      <p className="text-sm">
        {sale.itemCount} {sale.itemCount === 1 ? "item" : "items"}
        {sale.fulfilment === "take_now" ? null : (
          <span className="block">
            {sale.fulfilment === "pickup" ? "Shop pickup. It is on the pack desk." : "Bulk delivery. It is on the pack desk."}
          </span>
        )}
        {sale.duplicate ? <span className="block text-muted">This sale was already saved, so it was not added twice.</span> : null}
      </p>
      <div className="flex flex-col gap-2">
        <button type="button" onClick={onNewSale} className={buttonClass("primary", "h-14 min-h-14 w-full text-base")} autoFocus>
          New sale
        </button>
        {receipt}
        <Link href={`/admin/orders/${sale.orderId}`} className={buttonClass("secondary", "h-12 min-h-12 w-full")}>
          Open the invoice
        </Link>
        <Link href={`/admin/wholesale/${sale.customerId}`} className={buttonClass("ghost", "h-12 min-h-12 w-full")}>
          Customer account
        </Link>
      </div>
    </div>
  );
}
