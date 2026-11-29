import Link from "next/link";
import { requirePermission } from "@/server/auth/authorize";
import { booksReport, type BooksChannel } from "@/server/reporting/books";
import { formatGhs } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/wholesale-credit";
import { AdminPageHeader, AdminSection, EmptyState } from "@/components/admin/ui";
import { buttonClass } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const CHANNEL_LABEL: Record<BooksChannel, string> = {
  online: "Website",
  pos_retail: "Shop till",
  pos_wholesale: "Wholesale",
};

function chip(href: string, label: string, active: boolean) {
  return (
    <Link
      key={label}
      href={href}
      className={cn(buttonClass("ghost", "h-10 min-h-10 px-3 text-sm"), active && "bg-foreground text-background hover:bg-foreground")}
    >
      {label}
    </Link>
  );
}

export default async function BooksPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string }>;
}) {
  const params = await searchParams;
  const [, books] = await Promise.all([
    requirePermission("reports.read"),
    booksReport(params.range, { from: params.from, to: params.to }),
  ]);
  const range = books.window.range;
  const href = (next: string) => (next === "today" ? "/admin/reports" : `/admin/reports?range=${next}`);
  const agingTotal = books.aging.current + books.aging.d30 + books.aging.d60 + books.aging.d61;

  return (
    <div>
      <AdminPageHeader
        title="Books"
        description="Accra dates. Invoiced is the bill. Collected is money already received. What is still owed is not counted as cash. Profit is shown only for lines that have a cost price."
        action={
          <Link href="/admin/analytics" className={buttonClass("secondary", "h-12 min-h-12 w-full sm:w-auto")}>
            Analytics
          </Link>
        }
      />

      <div className="mt-4 flex flex-wrap gap-2">
        {chip(href("today"), "Today", range === "today")}
        {chip(href("yesterday"), "Yesterday", range === "yesterday")}
        {chip(href("7d"), "Last 7 days", range === "7d")}
        {chip(href("30d"), "Last 30 days", range === "30d")}
        {chip(href("month"), "This month", range === "month")}
      </div>
      <form className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end" method="get">
        <input type="hidden" name="range" value="custom" />
        <label className="text-sm">
          From
          <input name="from" type="date" defaultValue={params.from ?? books.window.from} className="input mt-1" />
        </label>
        <label className="text-sm">
          To
          <input name="to" type="date" defaultValue={params.to ?? books.window.to} className="input mt-1" />
        </label>
        <button className={buttonClass("secondary", "h-12 min-h-12")} type="submit">
          Use these days
        </button>
      </form>
      <p className="mt-3 text-sm text-muted">{books.window.label}</p>

      <dl className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-3">
        <div>
          <dt className="text-[11px] uppercase tracking-[0.14em] text-muted">Invoiced</dt>
          <dd className="mt-1 font-serif text-3xl tabular-nums">{formatGhs(books.invoiced)}</dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.14em] text-muted">Collected on those bills</dt>
          <dd className="mt-1 font-serif text-3xl tabular-nums">{formatGhs(books.collected)}</dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.14em] text-muted">Still owed on those bills</dt>
          <dd className="mt-1 font-serif text-3xl tabular-nums">{formatGhs(books.owed)}</dd>
        </div>
      </dl>

      <AdminSection className="mt-8" title="Where the bills came from" hint="Cancelled and unpaid website checkouts are left out.">
        <ul className="divide-y divide-border text-sm">
          {books.channels.map((row) => (
            <li key={row.channel} className="py-3">
              <p className="font-medium">
                {CHANNEL_LABEL[row.channel]}
                <span className="ml-2 font-normal text-muted">{row.invoices} bills</span>
              </p>
              <p className="mt-1 tabular-nums text-muted">
                {formatGhs(row.invoiced)} invoiced · {formatGhs(row.collected)} collected · {formatGhs(row.owed)} owed
              </p>
            </li>
          ))}
        </ul>
      </AdminSection>

      <div className="mt-8 grid gap-5 lg:grid-cols-2">
        <AdminSection title="Money taken in this period" hint="Payments recorded on these days, including money against older bills. Credit that was never paid is not here.">
          {books.taken.length === 0 ? (
            <p className="text-sm text-muted">No payment was recorded in this period.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {books.taken.map((row) => (
                <li key={row.method} className="flex justify-between gap-3 py-2">
                  <span>{paymentMethodLabel(row.method)}</span>
                  <span className="tabular-nums">{formatGhs(row.amount)}</span>
                </li>
              ))}
              <li className="flex justify-between gap-3 py-2 font-medium">
                <span>Total taken</span>
                <span className="tabular-nums">{formatGhs(books.takenTotal)}</span>
              </li>
            </ul>
          )}
        </AdminSection>

        <AdminSection title="Wholesale still owed, by age" hint="The whole account book as of today, not only bills opened in this period.">
          {agingTotal === 0 ? (
            <p className="text-sm text-muted">No wholesale customer owes anything.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              <li className="flex justify-between gap-3 py-2">
                <span>Not yet due</span>
                <span className="tabular-nums">{formatGhs(books.aging.current)}</span>
              </li>
              <li className="flex justify-between gap-3 py-2">
                <span>1–30 days overdue</span>
                <span className="tabular-nums">{formatGhs(books.aging.d30)}</span>
              </li>
              <li className="flex justify-between gap-3 py-2">
                <span>31–60 days overdue</span>
                <span className="tabular-nums">{formatGhs(books.aging.d60)}</span>
              </li>
              <li className="flex justify-between gap-3 py-2">
                <span>Over 60 days</span>
                <span className="tabular-nums">{formatGhs(books.aging.d61)}</span>
              </li>
            </ul>
          )}
        </AdminSection>
      </div>

      <AdminSection className="mt-8" title="Each cashier" hint="Bills they opened in this period. Website orders have no cashier, so they are not in this list.">
        {books.cashiers.length === 0 ? (
          <EmptyState title="No till bills in this period" body="Retail and wholesale sales taken at the till show here, under the person who sold them." />
        ) : (
          <ul className="divide-y divide-border text-sm">
            {books.cashiers.map((row) => (
              <li key={row.name} className="py-3">
                <p className="font-medium">
                  {row.name}
                  <span className="ml-2 font-normal text-muted">{row.invoices} bills</span>
                </p>
                <p className="mt-1 tabular-nums text-muted">
                  {formatGhs(row.invoiced)} invoiced · {formatGhs(row.collected)} collected · {formatGhs(row.owed)} owed
                </p>
              </li>
            ))}
          </ul>
        )}
      </AdminSection>

      <AdminSection className="mt-8" title="Profit" hint="Sale price minus the cost saved on the product. Lines with no cost are left out, not treated as pure profit.">
        {books.profit ? (
          <p className="text-sm">
            <span className="font-serif text-3xl tabular-nums">{formatGhs(books.profit.amount)}</span>
            <span className="mt-2 block text-muted">
              From {books.profit.covered} of {books.profit.lines} lines that have a cost price.
            </span>
          </p>
        ) : (
          <p className="text-sm text-muted">No cost prices on the lines sold in this period, so profit is not shown.</p>
        )}
      </AdminSection>

      <div className="mt-8 grid gap-5 lg:grid-cols-2">
        <AdminSection title="Wholesale customers" hint="Largest bills in this period.">
          {books.wholesaleCustomers.length === 0 ? (
            <p className="text-sm text-muted">No wholesale bills in this period.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {books.wholesaleCustomers.map((row) => (
                <li key={row.id} className="flex items-baseline justify-between gap-3 py-2">
                  <Link href={`/admin/wholesale/${row.id}`} className="text-accent">
                    {row.name}
                  </Link>
                  <span className="shrink-0 tabular-nums">
                    {formatGhs(row.invoiced)}
                    {row.owed > 0 ? <span className="block text-right text-xs text-muted">{formatGhs(row.owed)} owed</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </AdminSection>
        <AdminSection title="Wholesale pieces" hint="How many left the shelf on wholesale bills.">
          {books.wholesaleProducts.length === 0 ? (
            <p className="text-sm text-muted">No wholesale pieces in this period.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {books.wholesaleProducts.map((row) => (
                <li key={row.name} className="flex justify-between gap-3 py-2">
                  <span>
                    {row.name}
                    <span className="block text-xs text-muted">{row.quantity} pieces</span>
                  </span>
                  <span className="tabular-nums">{formatGhs(row.total)}</span>
                </li>
              ))}
            </ul>
          )}
        </AdminSection>
      </div>

      <AdminSection className="mt-8" title="Wholesale going out" hint="Taken now is already with the customer. Pickup and delivery still waiting are on the pack desk.">
        <ul className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
          <li>
            <p className="text-xs text-muted">Collected</p>
            <p className="font-serif text-2xl tabular-nums">{books.fulfilment.collected}</p>
          </li>
          <li>
            <p className="text-xs text-muted">Pickup waiting</p>
            <p className="font-serif text-2xl tabular-nums">{books.fulfilment.pickupWaiting}</p>
          </li>
          <li>
            <p className="text-xs text-muted">Delivery waiting</p>
            <p className="font-serif text-2xl tabular-nums">{books.fulfilment.deliveryWaiting}</p>
          </li>
          <li>
            <p className="text-xs text-muted">Delivered</p>
            <p className="font-serif text-2xl tabular-nums">{books.fulfilment.delivered}</p>
          </li>
        </ul>
      </AdminSection>
    </div>
  );
}
