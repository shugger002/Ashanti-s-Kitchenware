import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getWholesaleCustomer } from "@/server/wholesale/customers";
import {
  recordPaymentAction,
  reversePaymentAction,
  updateCreditAction,
  updateCustomerAction,
} from "@/app/admin/wholesale/actions";
import { customerStatusLabel, PAYMENT_METHODS, paymentMethodLabel } from "@/lib/wholesale-credit";
import {
  adminButton,
  AdminGlance,
  AdminPageHeader,
  AdminSection,
  AdminTable,
  BackLink,
  MobileCards,
  paymentLabel,
  paymentTone,
  StatusPill,
} from "@/components/admin/ui";
import { FormMessage, WholesaleCustomerFields } from "@/components/admin/wholesale-customer-fields";
import { buttonClass } from "@/components/ui/button";
import { formatAccraWhen } from "@/lib/accra-time";
import { formatGhs } from "@/lib/money";
import { cn } from "@/lib/utils";

const SAVED: Record<string, string> = {
  created: "Customer saved. Set a credit limit below if they may buy on credit.",
  details: "Details saved.",
  credit: "Credit terms saved.",
  payment: "Payment recorded and put against their invoices.",
  payment_credit: "Payment recorded. Money left over is kept on their account and pays the next invoice.",
  duplicate: "That payment was already recorded, so it was not added twice.",
  reversed: "Payment reversed. Its invoices owe that money again.",
};

function formatDay(value: string) {
  return new Intl.DateTimeFormat("en-GH", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${value}T00:00:00Z`),
  );
}

export default async function WholesaleCustomerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    saved?: string;
    paymentError?: string;
    paymentsError?: string;
    creditError?: string;
    detailsError?: string;
  }>;
}) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const [user, customer] = await Promise.all([requirePermission("wholesale.read"), getWholesaleCustomer(id)]);
  if (!customer) notFound();

  const canPay = hasPermission(user.roles, "payments.capture");
  const canCredit = hasPermission(user.roles, "wholesale.credit");
  const canEdit = hasPermission(user.roles, "wholesale.write");
  const open = customer.invoices.filter((invoice) => invoice.outstanding > 0);
  const saved = query.saved ? SAVED[query.saved] : undefined;

  return (
    <div>
      <BackLink href="/admin/wholesale">← Wholesale customers</BackLink>
      <AdminPageHeader
        title={customer.businessName}
        description={`${customer.contactName} · ${customer.phone}${customer.city ? ` · ${customer.city}` : ""}`}
        action={
          <StatusPill
            value={customer.status}
            tone={customer.status === "active" ? "neutral" : "attention"}
            label={customerStatusLabel(customer.status)}
          />
        }
      />
      {saved ? (
        <div className="mt-6">
          <FormMessage success={saved} />
        </div>
      ) : null}

      <AdminGlance
        items={[
          { href: "#invoices", label: "Owes", value: formatGhs(customer.owed) },
          {
            href: "#invoices",
            label: "Overdue",
            value: customer.overdueCount > 0 ? formatGhs(customer.overdueAmount) : "None",
            warn: customer.overdueCount > 0,
          },
          {
            href: "#credit",
            label: customer.creditLimit > 0 ? `Credit left of ${formatGhs(customer.creditLimit)}` : "Credit",
            value: customer.creditLimit > 0 ? formatGhs(customer.creditLeft) : "Cash only",
          },
          {
            href: "#payments",
            label: "Money on account",
            value: formatGhs(customer.unappliedCredit),
          },
        ]}
      />

      <div className="mt-8 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <div className="space-y-6">
          {canPay ? (
            <form action={recordPaymentAction} id="payment">
              <AdminSection
                title="Take a payment"
                hint={
                  open.length > 0
                    ? "Leave the invoice boxes empty to pay the oldest invoices first. Anything left over pays the next oldest, then stays on the account."
                    : "Nothing is owed right now. The payment will stay on the account and pay their next invoice."
                }
              >
                <FormMessage error={query.paymentError} />
                <input type="hidden" name="customerId" value={customer.id} />
                <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-sm">
                    Amount (GH₵)
                    <input name="amount" type="number" step="0.01" min="0.01" required inputMode="decimal" className="input mt-1" />
                  </label>
                  <label className="block text-sm">
                    How they paid
                    <select name="method" required defaultValue="" className="input mt-1">
                      <option value="" disabled>
                        Pick one
                      </option>
                      {PAYMENT_METHODS.map((method) => (
                        <option key={method} value={method}>
                          {paymentMethodLabel(method)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-sm">
                    Transaction ID or cheque number
                    <span className="mt-0.5 block text-xs text-muted">Needed for mobile money, bank transfer and cheque.</span>
                    <input name="reference" maxLength={120} autoComplete="off" className="input mt-1" />
                  </label>
                  <label className="block text-sm">
                    Note (optional)
                    <span className="mt-0.5 block text-xs text-muted">For example, who brought the money.</span>
                    <input name="note" maxLength={500} className="input mt-1" />
                  </label>
                </div>
                {open.length > 0 ? (
                  <fieldset className="mt-5">
                    <legend className="text-sm font-medium">Put it against particular invoices (optional)</legend>
                    <ul className="mt-2 divide-y divide-border border border-border">
                      {open.map((invoice) => (
                        <li key={invoice.orderId} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                          <div className="text-sm">
                            <span className="font-medium">{invoice.invoiceNumber ?? invoice.ref}</span>
                            <span className={cn("block text-xs text-muted", invoice.overdue && "text-accent")}>
                              Owes {formatGhs(invoice.outstanding)}
                              {invoice.dueDate ? ` · due ${formatDay(invoice.dueDate)}` : ""}
                              {invoice.overdue ? " · overdue" : ""}
                            </span>
                          </div>
                          <input type="hidden" name="allocOrderId" value={invoice.orderId} />
                          <label className="sr-only" htmlFor={`alloc-${invoice.orderId}`}>
                            Amount for {invoice.invoiceNumber ?? invoice.ref}
                          </label>
                          <input
                            id={`alloc-${invoice.orderId}`}
                            name="allocAmount"
                            type="number"
                            step="0.01"
                            min="0"
                            max={invoice.outstanding}
                            inputMode="decimal"
                            placeholder="0.00"
                            className="input h-11 min-h-11 w-32"
                          />
                        </li>
                      ))}
                    </ul>
                  </fieldset>
                ) : null}
                <button className={adminButton("mt-5")} type="submit">
                  Record payment
                </button>
              </AdminSection>
            </form>
          ) : null}

          <AdminSection title="Invoices" hint="Wholesale sales made to this customer." className="scroll-mt-6">
            <div id="invoices" />
            {customer.invoices.length === 0 ? (
              <p className="text-sm text-muted">No invoices yet. Wholesale sales at the till will show here.</p>
            ) : (
              <>
                <MobileCards className="mt-0">
                  {customer.invoices.map((invoice) => (
                    <li key={invoice.orderId} className="border border-border p-3 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <Link href={`/admin/orders/${invoice.orderId}`} className="font-medium hover:text-accent">
                          {invoice.invoiceNumber ?? invoice.ref}
                        </Link>
                        <StatusPill
                          value={invoice.paymentStatus}
                          tone={paymentTone(invoice.paymentStatus)}
                          label={paymentLabel(invoice.paymentStatus)}
                        />
                      </div>
                      <p className="mt-1 text-muted">
                        {formatGhs(invoice.total)} · paid {formatGhs(invoice.amountPaid)}
                      </p>
                      {invoice.outstanding > 0 ? (
                        <p className={cn("mt-1", invoice.overdue && "text-accent")}>
                          Owes {formatGhs(invoice.outstanding)}
                          {invoice.dueDate ? ` · due ${formatDay(invoice.dueDate)}` : ""}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </MobileCards>
                <AdminTable className="mt-0">
                  <thead>
                    <tr className="border-b border-border bg-surface text-xs text-muted">
                      <th className="px-4 py-3 font-medium">Invoice</th>
                      <th className="px-4 py-3 font-medium">Date</th>
                      <th className="px-4 py-3 font-medium">Total</th>
                      <th className="px-4 py-3 font-medium">Paid</th>
                      <th className="px-4 py-3 font-medium">Owes</th>
                      <th className="px-4 py-3 font-medium">Due</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customer.invoices.map((invoice) => (
                      <tr key={invoice.orderId} className="border-b border-border last:border-0">
                        <td className="px-4 py-3">
                          <Link href={`/admin/orders/${invoice.orderId}`} className="font-medium hover:text-accent">
                            {invoice.invoiceNumber ?? invoice.ref}
                          </Link>
                          <span className="mt-1 block">
                            <StatusPill
                              value={invoice.paymentStatus}
                              tone={paymentTone(invoice.paymentStatus)}
                              label={paymentLabel(invoice.paymentStatus)}
                            />
                          </span>
                        </td>
                        <td className="px-4 py-3 text-muted">{formatAccraWhen(invoice.createdAt)}</td>
                        <td className="px-4 py-3 tabular-nums">{formatGhs(invoice.total)}</td>
                        <td className="px-4 py-3 tabular-nums">{formatGhs(invoice.amountPaid)}</td>
                        <td className={cn("px-4 py-3 tabular-nums", invoice.overdue && "text-accent")}>
                          {invoice.outstanding > 0 ? formatGhs(invoice.outstanding) : "—"}
                        </td>
                        <td className={cn("px-4 py-3", invoice.overdue && "text-accent")}>
                          {invoice.dueDate && invoice.outstanding > 0
                            ? `${formatDay(invoice.dueDate)}${invoice.overdue ? " · overdue" : ""}`
                            : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </AdminTable>
              </>
            )}
          </AdminSection>

          <AdminSection title="Payments" hint="Every payment, and which invoices it paid.">
            <div id="payments" />
            <FormMessage error={query.paymentsError} />
            {customer.payments.length === 0 ? (
              <p className="text-sm text-muted">No payments recorded yet.</p>
            ) : (
              <ul className="divide-y divide-border border border-border">
                {customer.payments.map((payment) => (
                  <li key={payment.id} className="px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <p className={cn("font-medium tabular-nums", payment.status !== "successful" && "text-muted line-through")}>
                        {formatGhs(payment.amount)} · {paymentMethodLabel(payment.method)}
                      </p>
                      <p className="text-xs text-muted">
                        {formatAccraWhen(payment.createdAt)}
                        {payment.recordedBy ? ` · ${payment.recordedBy}` : ""}
                      </p>
                    </div>
                    {payment.reference ? <p className="mt-0.5 text-xs text-muted">Ref {payment.reference}</p> : null}
                    {payment.status === "reversed" ? <p className="mt-1 text-xs text-accent">Reversed</p> : null}
                    {payment.allocations.length > 0 ? (
                      <p className="mt-1 text-xs text-muted">
                        Paid{" "}
                        {payment.allocations.map((allocation, index) => (
                          <span key={allocation.orderId}>
                            {index > 0 ? ", " : ""}
                            <Link href={`/admin/orders/${allocation.orderId}`} className="hover:text-accent">
                              {allocation.ref}
                            </Link>{" "}
                            {formatGhs(allocation.amount)}
                          </span>
                        ))}
                      </p>
                    ) : null}
                    {payment.unapplied > 0 ? (
                      <p className="mt-1 text-xs">{formatGhs(payment.unapplied)} still on the account</p>
                    ) : null}
                    {payment.note ? <p className="mt-1 whitespace-pre-line text-xs text-muted">{payment.note}</p> : null}
                    {canCredit && payment.status === "successful" && payment.method !== "online" ? (
                      <details className="mt-2">
                        <summary className="cursor-pointer text-xs text-muted hover:text-accent">Reverse this payment</summary>
                        <form action={reversePaymentAction} className="mt-2 flex flex-col gap-2 sm:flex-row">
                          <input type="hidden" name="customerId" value={customer.id} />
                          <input type="hidden" name="paymentId" value={payment.id} />
                          <label className="sr-only" htmlFor={`reason-${payment.id}`}>
                            Why it is being reversed
                          </label>
                          <input
                            id={`reason-${payment.id}`}
                            name="reason"
                            required
                            minLength={3}
                            maxLength={500}
                            placeholder="Why, for example cheque bounced"
                            className="input h-11 min-h-11 flex-1"
                          />
                          <button type="submit" className={buttonClass("secondary", "h-11 min-h-11")}>
                            Reverse
                          </button>
                        </form>
                      </details>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </AdminSection>
        </div>

        <div className="space-y-6">
          <AdminSection title="Credit and terms" hint="Only the owner or a manager can change these.">
            <div id="credit" />
            <FormMessage error={query.creditError} />
            {canCredit ? (
              <form action={updateCreditAction} className="space-y-3">
                <input type="hidden" name="customerId" value={customer.id} />
                <label className="block text-sm">
                  Credit limit (GH₵)
                  <span className="mt-0.5 block text-xs text-muted">0 means cash only.</span>
                  <input
                    name="creditLimit"
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    defaultValue={customer.creditLimit}
                    className="input mt-1"
                  />
                </label>
                <label className="block text-sm">
                  Days to pay
                  <span className="mt-0.5 block text-xs text-muted">Invoices fall due this many days after the sale. 0 means pay now.</span>
                  <input
                    name="paymentTermsDays"
                    type="number"
                    min="0"
                    max="365"
                    step="1"
                    required
                    defaultValue={customer.paymentTermsDays}
                    className="input mt-1"
                  />
                </label>
                <label className="block text-sm">
                  Status
                  <select name="status" defaultValue={customer.status} className="input mt-1">
                    <option value="active">Active</option>
                    <option value="on_hold">On hold: no new credit</option>
                    <option value="blocked">Blocked: no sales</option>
                  </select>
                </label>
                <label className="block text-sm">
                  Why are you changing this?
                  <input name="reason" required minLength={3} maxLength={500} className="input mt-1" />
                </label>
                <button className={adminButton()} type="submit">
                  Save credit terms
                </button>
              </form>
            ) : (
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Credit limit</dt>
                  <dd>{customer.creditLimit > 0 ? formatGhs(customer.creditLimit) : "Cash only"}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Days to pay</dt>
                  <dd>{customer.paymentTermsDays > 0 ? `${customer.paymentTermsDays} days` : "Pay now"}</dd>
                </div>
              </dl>
            )}
          </AdminSection>

          <AdminSection title="Details">
            <div id="details" />
            <FormMessage error={query.detailsError} />
            {canEdit ? (
              <form action={updateCustomerAction}>
                <input type="hidden" name="customerId" value={customer.id} />
                <WholesaleCustomerFields values={customer} narrow />
                <button className={adminButton("mt-4")} type="submit">
                  Save details
                </button>
              </form>
            ) : (
              <dl className="space-y-2 text-sm">
                {customer.email ? <dd>{customer.email}</dd> : null}
                {customer.addressLine1 ? <dd>{customer.addressLine1}</dd> : null}
                {customer.notes ? <dd className="whitespace-pre-line text-muted">{customer.notes}</dd> : null}
              </dl>
            )}
          </AdminSection>
        </div>
      </div>
    </div>
  );
}
