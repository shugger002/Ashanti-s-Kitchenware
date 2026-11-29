import Link from "next/link";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getWholesaleGlance, listWholesaleCustomers, type CustomerFilter } from "@/server/wholesale/customers";
import { customerStatusLabel } from "@/lib/wholesale-credit";
import {
  adminButton,
  AdminGlance,
  AdminPageHeader,
  AdminTable,
  EmptyState,
  MobileCards,
  StatusPill,
  Toolbar,
} from "@/components/admin/ui";
import { buttonClass } from "@/components/ui/button";
import { formatGhs } from "@/lib/money";
import { cn } from "@/lib/utils";

function parseFilter(value?: string): CustomerFilter | "" {
  return value === "owes" || value === "overdue" || value === "hold" || value === "all" ? value : "";
}

function listHref(opts: { q?: string; filter?: string }) {
  const params = new URLSearchParams();
  if (opts.q?.trim()) params.set("q", opts.q.trim());
  if (opts.filter) params.set("filter", opts.filter);
  const query = params.toString();
  return query ? `/admin/wholesale?${query}` : "/admin/wholesale";
}

export default async function WholesalePage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; filter?: string }>;
}) {
  const params = await searchParams;
  const filter = parseFilter(params.filter);
  const [user, customers, glance] = await Promise.all([
    requirePermission("wholesale.read"),
    listWholesaleCustomers({ q: params.q, filter: filter || undefined }),
    getWholesaleGlance(),
  ]);
  const canAdd = hasPermission(user.roles, "wholesale.write");
  const filtered = Boolean(params.q?.trim() || filter);
  const chips = [
    { filter: "", label: "Everyone" },
    { filter: "owes", label: "Owes money" },
    { filter: "overdue", label: "Overdue" },
    { filter: "hold", label: "On hold or blocked" },
  ];

  return (
    <div>
      <AdminPageHeader
        title="Wholesale customers"
        description="Businesses that buy in bulk, what they owe, and how much more credit they can take. Open a customer to take a payment."
        action={
          canAdd ? (
            <Link href="/admin/wholesale/new" className={adminButton()}>
              Add customer
            </Link>
          ) : null
        }
      />
      <AdminGlance
        items={[
          { href: "/admin/wholesale", label: "Customers", value: glance.customers },
          { href: "/admin/wholesale?filter=owes", label: "Owed to the shop", value: formatGhs(glance.owed) },
          { href: "/admin/wholesale?filter=overdue", label: "Overdue", value: glance.overdue, warn: glance.overdue > 0 },
          { href: "/admin/wholesale?filter=hold", label: "On hold", value: glance.held, warn: glance.held > 0 },
        ]}
      />
      <Toolbar>
        <form className="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" method="get">
          <label htmlFor="wholesale-q" className="sr-only">
            Search wholesale customers
          </label>
          <input
            id="wholesale-q"
            name="q"
            defaultValue={params.q}
            placeholder="Business, contact or phone"
            className="input w-full sm:max-w-sm"
          />
          {filter ? <input type="hidden" name="filter" value={filter} /> : null}
          <button className={adminButton()} type="submit">
            Search
          </button>
          {filtered ? (
            <Link href="/admin/wholesale" className="inline-flex h-12 items-center text-sm text-muted hover:text-foreground">
              Clear
            </Link>
          ) : null}
        </form>
      </Toolbar>
      <div className="mt-3 flex flex-wrap gap-2">
        {chips.map((chip) => (
          <Link
            key={chip.label}
            href={listHref({ q: params.q, filter: chip.filter })}
            className={cn(
              buttonClass("ghost", "h-10 min-h-10 px-3 text-sm"),
              filter === chip.filter && "bg-foreground text-background hover:bg-foreground",
            )}
          >
            {chip.label}
          </Link>
        ))}
      </div>

      {customers.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title={filtered ? "No matching customers" : "No wholesale customers yet"}
            body={
              filtered
                ? "Clear the search or pick another filter."
                : "Add the shops and businesses that buy in bulk. Their invoices and payments will show here."
            }
            action={
              !filtered && canAdd ? (
                <Link href="/admin/wholesale/new" className={adminButton()}>
                  Add customer
                </Link>
              ) : null
            }
          />
        </div>
      ) : (
        <>
          <MobileCards>
            {customers.map((customer) => (
              <li key={customer.id}>
                <Link href={`/admin/wholesale/${customer.id}`} className="admin-panel block p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{customer.businessName}</p>
                      <p className="mt-0.5 text-sm text-muted">
                        {customer.contactName} · {customer.phone}
                      </p>
                    </div>
                    {customer.status !== "active" ? (
                      <StatusPill value={customer.status} tone="attention" label={customerStatusLabel(customer.status)} />
                    ) : null}
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <dt className="text-xs text-muted">Owes</dt>
                      <dd className={cn("tabular-nums", customer.overdueCount > 0 && "text-accent")}>
                        {formatGhs(customer.owed)}
                        {customer.overdueCount > 0 ? ` · ${customer.overdueCount} overdue` : ""}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">Credit left</dt>
                      <dd className="tabular-nums">
                        {customer.creditLimit > 0 ? formatGhs(customer.creditLeft) : "Cash only"}
                      </dd>
                    </div>
                  </dl>
                </Link>
              </li>
            ))}
          </MobileCards>
          <AdminTable className="mt-4">
            <thead>
              <tr className="border-b border-border bg-surface text-xs text-muted">
                <th className="px-4 py-3 font-medium">Business</th>
                <th className="px-4 py-3 font-medium">Contact</th>
                <th className="px-4 py-3 font-medium">Owes</th>
                <th className="px-4 py-3 font-medium">Overdue</th>
                <th className="px-4 py-3 font-medium">Credit left</th>
                <th className="px-4 py-3 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {customers.map((customer) => (
                <tr key={customer.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3">
                    <Link href={`/admin/wholesale/${customer.id}`} className="font-medium hover:text-accent">
                      {customer.businessName}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-muted">
                    {customer.contactName}
                    <span className="block text-xs">{customer.phone}</span>
                  </td>
                  <td className="px-4 py-3 tabular-nums">{formatGhs(customer.owed)}</td>
                  <td className={cn("px-4 py-3 tabular-nums", customer.overdueCount > 0 && "text-accent")}>
                    {customer.overdueCount > 0 ? formatGhs(customer.overdueAmount) : "—"}
                  </td>
                  <td className="px-4 py-3 tabular-nums">
                    {customer.creditLimit > 0 ? (
                      <>
                        {formatGhs(customer.creditLeft)}
                        <span className="block text-xs text-muted">of {formatGhs(customer.creditLimit)}</span>
                      </>
                    ) : (
                      <span className="text-muted">Cash only</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <StatusPill
                      value={customer.status}
                      tone={customer.status === "active" ? "neutral" : "attention"}
                      label={customerStatusLabel(customer.status)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </>
      )}
    </div>
  );
}
