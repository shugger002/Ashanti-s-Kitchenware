import Link from "next/link";
import { notFound } from "next/navigation";
import { paymentMethodLabel } from "@/lib/wholesale-credit";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getOrderById, ORDER_TRANSITIONS } from "@/server/orders/service";
import { addOrderNoteAction, capturePaymentAction, transitionOrderAction } from "@/app/admin/orders/actions";
import { OrderReturnForm } from "@/components/admin/order-return-form";
import { listOrderReturns, listReturnableLines } from "@/server/orders/returns";
import { syncMoolreOrder, type MoolreDeskState } from "@/server/payments/moolre-sync";
import { formatGhs } from "@/lib/money";
import { formatAccraWhen } from "@/lib/accra-time";
import { ghanaInternationalMsisdn } from "@/lib/phone-gh";
import { customerWhatsAppHref } from "@/lib/order-whatsapp";
import { OrderWhatsAppLink } from "@/components/admin/whatsapp-link";
import { PrintTicketButton } from "@/components/admin/print-ticket";
import { CUSTOMER_TRACK_STEPS, customerTrackIndex, forwardOrderSteps, ORDER_STATUS_LABEL, staffNextLabel } from "@/lib/order-status";
import { buttonClass } from "@/components/ui/button";
import {
  adminButton,
  AdminGlance,
  AdminPageHeader,
  AdminSection,
  BackLink,
  orderTone,
  paymentLabel,
  paymentTone,
  StatusPill,
} from "@/components/admin/ui";

function text(value: unknown) {
  return value == null ? "" : String(value);
}

function money(value: unknown) {
  return formatGhs(Number(value ?? 0));
}

function moolreNote(state: MoolreDeskState) {
  if (state === "pending") return "Moolre is still waiting for the customer to approve the prompt.";
  if (state === "failed") return "Moolre declined this debit.";
  if (state === "mismatch") return "Moolre reports a payment, but the amount does not match this order.";
  if (state === "unknown") return "Moolre has no final result for this payment yet.";
  if (state === "unreachable") return "Moolre could not be checked just now. This desk still shows the last status it stored.";
  return "";
}

function nextStepHint(status: string, method: string, channel: string) {
  if (channel === "pos_wholesale" && (status === "paid" || status === "packing")) {
    return method === "collection"
      ? "Wholesale pickup. Pack it, then mark it ready at the shop. What they still owe stays on the account. Packing does not take stock again."
      : "Wholesale delivery. Pack it, then send it out. What they still owe stays on the account. Packing does not take stock again.";
  }
  if (status === "pending_payment") {
    return "Waiting for payment. Use Mark as paid below once you can see the money. Unpaid orders free their stock after 2 hours.";
  }
  if (status === "cancelled") {
    return "This order was cancelled after it was paid and the stock had gone. Send the money back, then mark it refunded.";
  }
  if (status === "paid") {
    return method === "collection"
      ? "Pack first. After that you can mark it ready at the shop, then collected. Mark refunded only after the money has gone back on MoMo or card."
      : "Pack first. After that you can send it out, then mark it delivered. Mark refunded only after the money has gone back on MoMo or card.";
  }
  if (status === "packing") {
    return method === "collection"
      ? "When the pack is ready on the floor, mark it ready at the shop."
      : "When the rider leaves, send it out for delivery.";
  }
  if (status === "shipped") return "When the customer has the goods, mark it delivered.";
  if (status === "ready_for_collection") return "When they pick it up at the shop, mark it collected.";
  return "Choose the step that has just happened.";
}

export default async function AdminOrderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await requirePermission("orders.read");
  const { error } = await searchParams;
  const canWrite = hasPermission(user.roles, "orders.write");
  const canCapture = hasPermission(user.roles, "payments.capture");
  const { id } = await params;
  const moolre = await syncMoolreOrder(id);
  const [data, returnLines, orderReturns] = await Promise.all([getOrderById(id), listReturnableLines(id), listOrderReturns(id)]);
  if (!data) notFound();
  const order = data.order;
  const status = text(order.status);
  const paymentStatus = text(order.payment_status);
  const method = text(order.delivery_method);
  const allowed = (ORDER_TRANSITIONS[status] ?? []).filter((value) => {
    if (method === "collection" && (value === "shipped" || value === "delivered")) return false;
    if (method === "delivery" && (value === "ready_for_collection" || value === "collected")) return false;
    return true;
  });
  const forward = forwardOrderSteps(status, method, ORDER_TRANSITIONS);
  const address = [order.address_line1, order.address_line2, order.city, order.region, order.country]
    .map(text)
    .filter(Boolean)
    .join(", ");
  const shippingAmount = Number(order.shipping_amount ?? 0);
  const discountAmount = Number(order.discount_amount ?? 0);
  const customerStep = customerTrackIndex(status);
  const pieceCount = data.items.reduce((sum, item) => sum + item.quantity, 0);
  const channel = text(order.channel) || "online";
  const wholesaleId = text(order.wholesale_customer_id);
  const danger = allowed.filter((value) => {
    if (channel === "pos_wholesale") return false;
    if (value === "cancelled") return paymentStatus !== "paid";
    if (value === "refunded") return canCapture && paymentStatus === "paid";
    return false;
  });
  const canTakePayment = canCapture && paymentStatus !== "paid" && status === "pending_payment";
  const canRefund = canCapture || hasPermission(user.roles, "pos.approve");
  const canReturn = canWrite && !["pending_payment", "cancelled", "refunded"].includes(status);
  const returnedValue = Number(order.returned_value ?? 0);
  const stillOwed =
    status === "refunded" || status === "cancelled"
      ? 0
      : Math.max(0, Number(order.total) - returnedValue - Number(order.amount_paid));
  const primaryStep = forward[0];
  const laterSteps = forward.slice(1);
  const waDigits = ghanaInternationalMsisdn(text(order.phone));
  const waHref = customerWhatsAppHref({
    phone: text(order.phone),
    publicRef: text(order.public_ref),
    fullName: text(order.full_name),
    items: data.items.map((item) => ({ name: item.product_name, quantity: item.quantity, sku: item.sku })),
    totalLabel: money(order.total),
    deliveryMethod: method,
    address,
    deliveryNote: text(order.delivery_instructions) || undefined,
  });

  return (
    <div className="pack-ticket space-y-6">
      <BackLink href="/admin/orders">Work now</BackLink>
      <AdminPageHeader
        title={text(order.public_ref)}
        description={`${text(order.full_name)} · ${text(order.phone)} · Placed ${order.created_at ? formatAccraWhen(String(order.created_at)) : ""}`}
        action={
          <span className="flex flex-wrap gap-2 print:hidden">
            <StatusPill value={status} tone={orderTone(status)} />
            <StatusPill value={paymentStatus} tone={paymentTone(paymentStatus)} label={paymentLabel(paymentStatus)} />
            <PrintTicketButton />
            <Link href={`/admin/orders/${id}/receipt`} className={buttonClass("secondary", "h-12 min-h-12 w-full sm:w-auto")}>
              {text(order.invoice_number) ? "Invoice" : "Receipt"}
            </Link>
          </span>
        }
      />
      <AdminGlance
        className="mt-0"
        items={[
          { label: "Pieces", value: pieceCount },
          { label: "Payment", value: paymentLabel(paymentStatus), warn: paymentStatus !== "paid" },
          { label: "How it goes", value: method === "collection" ? "Collection" : "Delivery" },
          { label: "Total", value: money(order.total) },
        ]}
      />

      <div className="flex max-w-xl flex-col gap-2 print:hidden lg:hidden">
        {waDigits.length >= 11 ? (
          <a href={`tel:+${waDigits}`} className={adminButton()}>
            Call customer
          </a>
        ) : null}
        {waHref ? <OrderWhatsAppLink href={waHref} labeled /> : null}
      </div>

      {canWrite && forward.length + danger.length > 0 ? (
        <form action={transitionOrderAction} className="max-w-xl print:hidden">
          <AdminSection title="Next step" hint={nextStepHint(status, method, channel)}>
            <input type="hidden" name="orderId" value={id} />
            {error ? (
              <p className="mb-4 border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent" role="alert">
                {error}
              </p>
            ) : null}
            <label className="block text-sm">
              Rider note (staff only)
              <input name="trackingNumber" className="input mt-1" placeholder="Customers do not see this" />
            </label>
            {danger.length > 0 ? (
              <label className="mt-3 block text-sm">
                Admin password for cancel or refund
                <input type="password" name="confirmPassword" autoComplete="current-password" className="input mt-1" />
              </label>
            ) : null}
            <div className="mt-4 flex flex-col gap-2">
              {primaryStep ? (
                <button className={adminButton()} type="submit" name="toStatus" value={primaryStep}>
                  {staffNextLabel(primaryStep)}
                </button>
              ) : null}
              {laterSteps.map((value) => (
                <button
                  key={value}
                  className={buttonClass("secondary", "h-12 min-h-12 w-full sm:w-auto")}
                  type="submit"
                  name="toStatus"
                  value={value}
                >
                  {staffNextLabel(value)}
                </button>
              ))}
              {danger.map((value) => (
                <button
                  key={value}
                  className={buttonClass("ghost", "h-12 min-h-12 w-full text-accent sm:w-auto")}
                  type="submit"
                  name="toStatus"
                  value={value}
                >
                  {staffNextLabel(value)}
                </button>
              ))}
            </div>
          </AdminSection>
        </form>
      ) : canWrite ? (
        <AdminSection title="This order">
          <p className="text-sm text-muted">Nothing left to move. It is finished, cancelled, or refunded.</p>
        </AdminSection>
      ) : null}

      {customerStep < 0 ? (
        <p className="text-sm text-muted">{ORDER_STATUS_LABEL[status] ?? status}</p>
      ) : (
        <ol className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
          {CUSTOMER_TRACK_STEPS.map((label, index) => (
            <li
              key={label}
              className={`text-sm ${index === customerStep ? "font-medium text-accent" : index < customerStep ? "text-foreground" : "text-muted"}`}
            >
              <span className="sm:hidden">{index === customerStep ? "Now · " : index < customerStep ? "Done · " : ""}</span>
              {label}
              {index < CUSTOMER_TRACK_STEPS.length - 1 ? (
                <span className="ml-3 hidden text-muted sm:inline" aria-hidden>
                  →
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      )}

      <div className="grid gap-5 lg:grid-cols-[1.15fr_0.85fr]">
        <div className="space-y-5 lg:col-start-2 lg:row-start-1">
          <AdminSection title="Reach them">
            <p className="text-base">{text(order.full_name)}</p>
            <p className="mt-1 text-sm">{text(order.phone)}</p>
            <div className="mt-4 hidden flex-col gap-2 lg:flex">
              {waDigits.length >= 11 ? (
                <a href={`tel:+${waDigits}`} className={adminButton()}>
                  Call customer
                </a>
              ) : null}
              {waHref ? (
                <OrderWhatsAppLink href={waHref} labeled />
              ) : (
                <p className="text-xs text-muted">No WhatsApp number on this order.</p>
              )}
            </div>
          </AdminSection>

          {channel === "pos_wholesale" ? (
            <AdminSection title={`Invoice ${text(order.invoice_number)}`} hint="Wholesale sale at the till.">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Total</dt>
                  <dd className="tabular-nums">{money(order.total)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Paid</dt>
                  <dd className="tabular-nums">{money(order.amount_paid)}</dd>
                </div>
                {returnedValue > 0 ? (
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted">Returned</dt>
                    <dd className="tabular-nums">{money(returnedValue)}</dd>
                  </div>
                ) : null}
                <div className="flex justify-between gap-3">
                  <dt className="text-muted">Still owed</dt>
                  <dd className={`tabular-nums ${stillOwed > 0 ? "text-accent" : ""}`}>{money(stillOwed)}</dd>
                </div>
                {order.due_date && stillOwed > 0 ? (
                  <div className="flex justify-between gap-3">
                    <dt className="text-muted">Due</dt>
                    <dd>
                      {order.due_date instanceof Date
                        ? order.due_date.toLocaleDateString("en-GH", { day: "numeric", month: "short", year: "numeric" })
                        : text(order.due_date).slice(0, 10)}
                    </dd>
                  </div>
                ) : null}
              </dl>
              {data.allocations.length > 0 ? (
                <ul className="mt-3 divide-y divide-border border-t border-border text-sm">
                  {data.allocations.map((allocation) => (
                    <li key={allocation.payment_id} className="flex justify-between gap-3 py-2">
                      <span className={allocation.status === "successful" ? "" : "text-muted line-through"}>
                        {paymentMethodLabel(allocation.method)}
                        {allocation.provider_ref ? ` · ${allocation.provider_ref}` : ""}
                        <span className="block text-xs text-muted">{formatAccraWhen(allocation.created_at)}</span>
                      </span>
                      <span className="tabular-nums">{money(allocation.amount)}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {wholesaleId ? (
                <div className="mt-4 flex flex-col gap-2">
                  <Link href={`/admin/wholesale/${wholesaleId}#payment`} className={adminButton()}>
                    {stillOwed > 0 ? "Take a payment" : "Customer account"}
                  </Link>
                </div>
              ) : null}
            </AdminSection>
          ) : null}

          {paymentStatus !== "paid" && moolreNote(moolre) && !canCapture ? (
            <AdminSection title="Moolre">
              <p className="text-sm text-muted">{moolreNote(moolre)}</p>
            </AdminSection>
          ) : null}

          {canTakePayment ? (
            <form action={capturePaymentAction}>
              <AdminSection
                title="Mark as paid"
                hint="Use this only if you can see the real payment on Hubtel, Moolre, or the bank. Type the payment number from there."
              >
                {moolreNote(moolre) ? <p className="mb-4 text-sm text-muted">{moolreNote(moolre)}</p> : null}
                <input type="hidden" name="orderId" value={id} />
                <label className="block text-sm">
                  Payment number
                  <input name="providerRef" required className="input mt-1" />
                </label>
                <label className="mt-3 block text-sm">
                  Note
                  <input name="note" className="input mt-1" />
                </label>
                <button className={`${adminButton()} mt-4`} type="submit">
                  Mark paid
                </button>
              </AdminSection>
            </form>
          ) : paymentStatus === "paid" && channel !== "pos_wholesale" ? (
            <AdminSection title="Payment">
              <p className="text-sm text-muted">Marked paid.</p>
              {data.payments.length > 0 ? (
                <ul className="mt-3 divide-y divide-border text-sm">
                  {data.payments.map((payment) => {
                    const row = payment as Record<string, unknown>;
                    return (
                      <li key={text(row.id)} className="flex justify-between gap-3 py-2">
                        <span>
                          {text(row.method) && text(row.provider) === "pos"
                            ? `${paymentMethodLabel(text(row.method))} at the till`
                            : text(row.provider)}
                          {text(row.provider_ref) ? ` · ${text(row.provider_ref)}` : ""}
                          <span className="block text-xs text-muted">{text(row.status)}</span>
                        </span>
                        <span className="font-serif tabular-nums">{money(row.amount)}</span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </AdminSection>
          ) : null}

          {data.shipments.length > 0 ? (
            <AdminSection title="Delivery notes">
              <ul className="space-y-2 text-sm">
                {data.shipments.map((shipment) => {
                  const row = shipment as Record<string, unknown>;
                  return (
                    <li key={text(row.id)}>
                      {text(row.carrier) || "Rider not named"}
                      {text(row.tracking_number) ? ` · ${text(row.tracking_number)}` : ""}
                      <span className="block text-xs text-muted">{text(row.status)}</span>
                    </li>
                  );
                })}
              </ul>
            </AdminSection>
          ) : null}

          <form action={addOrderNoteAction}>
            <AdminSection title="Staff notes">
              {canWrite ? (
                <>
                  <input type="hidden" name="orderId" value={id} />
                  <label className="block text-sm">
                    Note
                    <textarea name="note" required placeholder={`From ${user.email}`} className="input mt-1" rows={3} />
                  </label>
                  <button className={`${adminButton()} mt-4`} type="submit">
                    Add note
                  </button>
                </>
              ) : null}
              {data.history.length > 0 ? (
                <ol className="mt-4 divide-y divide-border text-sm">
                  {data.history.map((entry) => {
                    const row = entry as Record<string, unknown>;
                    const from = text(row.from_status);
                    const to = text(row.to_status);
                    const same = from === to;
                    return (
                      <li key={text(row.id)} className="py-3">
                        <p className="text-xs text-muted">
                          {row.created_at ? new Date(String(row.created_at)).toLocaleString("en-GH") : ""}
                        </p>
                        <p className="mt-1">
                          {same
                            ? "Note"
                            : `${ORDER_STATUS_LABEL[from] ?? (from.replaceAll("_", " ") || "-")} → ${ORDER_STATUS_LABEL[to] ?? to.replaceAll("_", " ")}`}
                        </p>
                        {text(row.note) ? <p className="mt-1 text-muted">{text(row.note)}</p> : null}
                      </li>
                    );
                  })}
                </ol>
              ) : null}
            </AdminSection>
          </form>
        </div>

        <div className="space-y-5 lg:col-start-1 lg:row-start-1">
          <AdminSection title="What to pack" hint={`${pieceCount} ${pieceCount === 1 ? "piece" : "pieces"}`}>
            <ul className="divide-y divide-border text-sm">
              {data.items.map((item) => (
                <li key={item.id} className="flex gap-3 py-3">
                  {item.image_url ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.image_url} alt="" className="aspect-[4/3] h-16 w-auto shrink-0 object-cover" />
                  ) : (
                    <span className="flex h-16 w-16 shrink-0 items-center justify-center border border-border bg-white text-[10px] text-muted">
                      {item.sku.slice(0, 6)}
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    {item.product_name}
                    <span className="block text-xs text-muted">
                      Sheet code {item.sku} · {item.quantity} × {formatGhs(Number(item.unit_price))}
                    </span>
                  </span>
                  <span className="shrink-0 font-serif tabular-nums">{formatGhs(Number(item.line_total ?? item.unit_price))}</span>
                </li>
              ))}
            </ul>
            <dl className="mt-4 space-y-1 border-t border-border pt-4 text-sm">
              <div className="flex justify-between">
                <dt className="text-muted">Subtotal</dt>
                <dd className="font-serif tabular-nums">{money(order.subtotal)}</dd>
              </div>
              {discountAmount > 0 ? (
                <div className="flex justify-between">
                  <dt className="text-muted">Code {text(order.coupon_code)}</dt>
                  <dd className="font-serif tabular-nums">−{money(discountAmount)}</dd>
                </div>
              ) : null}
              <div className="flex justify-between">
                <dt className="text-muted">Delivery</dt>
                <dd className={shippingAmount > 0 ? "font-serif tabular-nums" : "text-muted"}>
                  {shippingAmount > 0
                    ? money(order.shipping_amount)
                    : method === "collection"
                      ? "Collection"
                      : "Quoted on WhatsApp"}
                </dd>
              </div>
              <div className="flex justify-between font-medium">
                <dt>Total</dt>
                <dd className="font-serif tabular-nums">{money(order.total)}</dd>
              </div>
              {returnedValue > 0 ? (
                <div className="flex justify-between">
                  <dt className="text-muted">Returned</dt>
                  <dd className="font-serif tabular-nums">{money(returnedValue)}</dd>
                </div>
              ) : null}
            </dl>
          </AdminSection>

          {canReturn || orderReturns.length > 0 ? (
            <OrderReturnForm
              orderId={id}
              lines={canReturn ? returnLines : []}
              returns={orderReturns}
              canRefund={canRefund}
              wholesale={channel === "pos_wholesale"}
              error={error}
            />
          ) : null}

          <AdminSection title="Customer">
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Name</dt>
                <dd className="mt-0.5">{text(order.full_name)}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Phone</dt>
                <dd className="mt-0.5">
                  {waDigits.length >= 11 ? (
                    <a href={`tel:+${waDigits}`} className="text-accent">
                      {text(order.phone)}
                    </a>
                  ) : (
                    text(order.phone)
                  )}
                </dd>
              </div>
              {text(order.email) ? (
                <div>
                  <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Email</dt>
                  <dd className="mt-0.5">
                    <a href={`mailto:${text(order.email)}`} className="text-muted">
                      {text(order.email)}
                    </a>
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">
                  {method === "collection" ? "Collection" : "Delivery address"}
                </dt>
                <dd className="mt-0.5 leading-relaxed">
                  {method === "collection" ? "Collect at the Accra shop." : address || "No street address on this order."}
                </dd>
              </div>
              {text(order.recipient_name) ? (
                <div>
                  <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Receives it</dt>
                  <dd className="mt-0.5">
                    {text(order.recipient_name)}
                    {text(order.recipient_phone) ? ` · ${text(order.recipient_phone)}` : ""}
                  </dd>
                </div>
              ) : null}
              {text(order.requested_delivery_on) ? (
                <div>
                  <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Asked for</dt>
                  <dd className="mt-0.5">{text(order.requested_delivery_on).slice(0, 10)}</dd>
                </div>
              ) : null}
              {text(order.delivery_instructions) ? (
                <div>
                  <dt className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted">Note on the order</dt>
                  <dd className="mt-0.5 text-muted">{text(order.delivery_instructions)}</dd>
                </div>
              ) : null}
            </dl>
          </AdminSection>
        </div>
      </div>
    </div>
  );
}
