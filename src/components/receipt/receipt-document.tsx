import { formatGhs } from "@/lib/money";
import { formatAccraWhen } from "@/lib/accra-time";
import type { Paper } from "@/lib/receipt";
import type { ReceiptDocument, ReceiptShop } from "@/server/receipts/service";

const PAGE_CSS: Record<Paper, string> = {
  "58": "@page { size: 58mm auto; margin: 2mm; }",
  "80": "@page { size: 80mm auto; margin: 3mm; }",
  a4: "@page { size: A4; margin: 14mm; }",
};

export function formatDueDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(`${value.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-GH", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Accra" });
}

export function documentTitle(doc: ReceiptDocument): string {
  if (doc.kind === "invoice") return `Invoice ${doc.invoiceNumber}`;
  if (doc.paymentStatus === "paid" || doc.paymentStatus === "refunded") return `Receipt ${doc.publicRef}`;
  return `Order ${doc.publicRef}`;
}

function stamp(doc: ReceiptDocument): string | null {
  if (doc.status === "refunded" || doc.paymentStatus === "refunded") return "Refunded";
  if (doc.status === "cancelled") return "Cancelled";
  if (doc.kind === "receipt" && doc.paymentStatus !== "paid") return "Not paid";
  return null;
}

function Row({ label, value, strong, className = "" }: { label: string; value: string; strong?: boolean; className?: string }) {
  return (
    <div className={`flex justify-between gap-3 ${strong ? "font-semibold" : ""} ${className}`}>
      <dt>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

function Totals({ doc }: { doc: ReceiptDocument }) {
  const due = formatDueDate(doc.dueDate);
  return (
    <dl className="space-y-0.5">
      {doc.discount > 0 || doc.shipping > 0 ? <Row label="Subtotal" value={formatGhs(doc.subtotal)} /> : null}
      {doc.discount > 0 ? (
        <Row label={doc.couponCode ? `Code ${doc.couponCode}` : "Discount"} value={`−${formatGhs(doc.discount)}`} />
      ) : null}
      {doc.shipping > 0 ? <Row label="Delivery" value={formatGhs(doc.shipping)} /> : null}
      <Row label="Total" value={formatGhs(doc.total)} strong className="text-[1.15em]" />
      {doc.savings > 0 ? <Row label="Wholesale saving" value={formatGhs(doc.savings)} /> : null}
      {doc.kind === "invoice" ? (
        <>
          <Row label="Paid" value={formatGhs(doc.amountPaid)} />
          <Row label={doc.balance > 0 && due ? `Balance due ${due}` : "Balance"} value={formatGhs(doc.balance)} strong />
        </>
      ) : null}
    </dl>
  );
}

function Payments({ doc }: { doc: ReceiptDocument }) {
  if (doc.payments.length === 0) return null;
  return (
    <ul className="space-y-1">
      {doc.payments.map((payment, index) => (
        <li key={`${payment.when}-${index}`} className={payment.reversed ? "line-through opacity-60" : ""}>
          <div className="flex justify-between gap-3">
            <span>
              {payment.label}
              {payment.reference ? ` · ${payment.reference}` : ""}
            </span>
            <span className="tabular-nums">{formatGhs(payment.amount)}</span>
          </div>
          {payment.tendered != null ? (
            <div className="flex justify-between gap-3">
              <span>Cash given</span>
              <span className="tabular-nums">{formatGhs(payment.tendered)}</span>
            </div>
          ) : null}
          {payment.change != null && payment.change > 0 ? (
            <div className="flex justify-between gap-3">
              <span>Change</span>
              <span className="tabular-nums">{formatGhs(payment.change)}</span>
            </div>
          ) : null}
          {doc.kind === "invoice" ? <div className="text-[0.85em] opacity-70">{formatAccraWhen(payment.when)}</div> : null}
        </li>
      ))}
    </ul>
  );
}

function RollReceipt({ doc, shop, paper }: { doc: ReceiptDocument; shop: ReceiptShop; paper: "58" | "80" }) {
  const mark = stamp(doc);
  return (
    <article
      className={`receipt-paper mx-auto bg-white font-mono text-black shadow-sm print:w-full print:p-0 print:shadow-none ${paper === "58" ? "w-[58mm] p-[2mm] text-[10.5px]" : "w-[80mm] p-[3mm] text-[12px]"} leading-snug`}
    >
      <header className="text-center">
        <p className="text-[1.25em] font-bold">{shop.name}</p>
        <p>{shop.address}</p>
        <p>{shop.phone}</p>
      </header>
      <hr className="my-2 border-dashed border-black" />
      <p className="text-center font-semibold uppercase">{documentTitle(doc)}</p>
      {mark ? <p className="mt-1 border border-black text-center font-bold uppercase">{mark}</p> : null}
      <dl className="mt-2 space-y-0.5">
        <Row label="Date" value={formatAccraWhen(doc.createdAt)} />
        {doc.kind === "invoice" ? <Row label="Ref" value={doc.publicRef} /> : null}
        {doc.cashierName ? <Row label="Served by" value={doc.cashierName} /> : null}
        {doc.customer.businessName ? <Row label="Customer" value={doc.customer.businessName} /> : null}
        {!doc.customer.businessName && doc.customer.name && doc.customer.name !== "Walk-in customer" ? (
          <Row label="Customer" value={doc.customer.name} />
        ) : null}
      </dl>
      <hr className="my-2 border-dashed border-black" />
      <ul className="space-y-1.5">
        {doc.lines.map((line, index) => (
          <li key={`${line.sku}-${index}`}>
            <p className="break-words">{line.name}</p>
            <div className="flex justify-between gap-2">
              <span className="tabular-nums">
                {line.quantity} × {formatGhs(line.unitPrice)}
                {line.wholesale ? " (bulk)" : ""}
              </span>
              <span className="tabular-nums">{formatGhs(line.lineTotal)}</span>
            </div>
          </li>
        ))}
      </ul>
      <hr className="my-2 border-dashed border-black" />
      <Totals doc={doc} />
      {doc.payments.length > 0 ? (
        <>
          <hr className="my-2 border-dashed border-black" />
          <Payments doc={doc} />
        </>
      ) : null}
      <hr className="my-2 border-dashed border-black" />
      <footer className="space-y-1 text-center">
        <p>Thank you for shopping with us.</p>
        <p>Keep this receipt for returns and warranty.</p>
      </footer>
    </article>
  );
}

function PageInvoice({ doc, shop }: { doc: ReceiptDocument; shop: ReceiptShop }) {
  const mark = stamp(doc);
  const due = formatDueDate(doc.dueDate);
  const tiered = doc.lines.some((line) => line.wholesale);
  return (
    <article className="receipt-paper mx-auto w-full max-w-[210mm] bg-white p-8 shadow-sm print:shadow-none text-[13px] leading-relaxed text-black print:max-w-none print:p-0">
      <header className="flex flex-wrap items-start justify-between gap-6 border-b border-black pb-5">
        <div>
          <p className="font-serif text-2xl">{shop.name}</p>
          <p>{shop.address}</p>
          <p>
            {shop.phone} · {shop.email}
          </p>
        </div>
        <div className="text-right">
          <p className="text-xl font-semibold uppercase tracking-wide">{doc.kind === "invoice" ? "Invoice" : "Receipt"}</p>
          <p className="font-medium">{doc.invoiceNumber ?? doc.publicRef}</p>
          <p>Date {formatAccraWhen(doc.createdAt)}</p>
          {doc.kind === "invoice" && doc.balance > 0 && due ? <p className="font-medium">Due {due}</p> : null}
          {mark ? <p className="mt-2 inline-block border-2 border-black px-2 font-bold uppercase">{mark}</p> : null}
        </div>
      </header>

      <section className="grid gap-6 py-5 sm:grid-cols-2 print:grid-cols-2">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em]">{doc.kind === "invoice" ? "Bill to" : "Customer"}</p>
          {doc.customer.businessName ? <p className="font-medium">{doc.customer.businessName}</p> : null}
          <p>{doc.customer.name}</p>
          {doc.customer.phone ? <p>{doc.customer.phone}</p> : null}
          {doc.customer.email ? <p>{doc.customer.email}</p> : null}
          {doc.customer.address ? <p>{doc.customer.address}</p> : null}
          {doc.customer.taxId ? <p>TIN {doc.customer.taxId}</p> : null}
        </div>
        <div className="sm:text-right print:text-right">
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em]">Reference</p>
          <p>{doc.publicRef}</p>
          {doc.cashierName ? <p>Served by {doc.cashierName}</p> : null}
        </div>
      </section>

      <table className="w-full border-collapse">
        <thead>
          <tr className="border-y border-black text-left text-[11px] uppercase tracking-[0.1em]">
            <th className="py-2 pr-2 font-semibold">Item</th>
            <th className="py-2 pr-2 text-right font-semibold">Qty</th>
            {tiered ? <th className="py-2 pr-2 text-right font-semibold">Shelf price</th> : null}
            <th className="py-2 pr-2 text-right font-semibold">Unit price</th>
            <th className="py-2 text-right font-semibold">Amount</th>
          </tr>
        </thead>
        <tbody>
          {doc.lines.map((line, index) => (
            <tr key={`${line.sku}-${index}`} className="border-b border-black/20 align-top">
              <td className="py-2 pr-2">
                {line.name}
                <span className="block text-[11px] opacity-70">{line.sku}</span>
              </td>
              <td className="py-2 pr-2 text-right tabular-nums">{line.quantity}</td>
              {tiered ? (
                <td className="py-2 pr-2 text-right tabular-nums opacity-70">
                  {line.retailUnitPrice != null ? formatGhs(line.retailUnitPrice) : ""}
                </td>
              ) : null}
              <td className="py-2 pr-2 text-right tabular-nums">{formatGhs(line.unitPrice)}</td>
              <td className="py-2 text-right tabular-nums">{formatGhs(line.lineTotal)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-5 flex flex-wrap justify-between gap-8">
        <div className="min-w-[14rem] flex-1">
          {doc.payments.length > 0 ? (
            <>
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.14em]">Payments</p>
              <Payments doc={doc} />
            </>
          ) : null}
        </div>
        <div className="w-full max-w-xs">
          <Totals doc={doc} />
        </div>
      </div>

      <footer className="mt-10 border-t border-black pt-4 text-[12px]">
        {doc.kind === "invoice" && doc.balance > 0 ? (
          <p>Please pay the balance by the due date. Quote {doc.invoiceNumber} with your payment.</p>
        ) : null}
        <p>Thank you for your business.</p>
      </footer>
    </article>
  );
}

export function ReceiptView({ doc, shop, paper }: { doc: ReceiptDocument; shop: ReceiptShop; paper: Paper }) {
  return (
    <>
      <style>{`${PAGE_CSS[paper]} @media print { html, body { background: #fff !important; } }`}</style>
      {paper === "a4" ? <PageInvoice doc={doc} shop={shop} /> : <RollReceipt doc={doc} shop={shop} paper={paper} />}
    </>
  );
}
