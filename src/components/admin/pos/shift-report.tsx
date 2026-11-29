import Link from "next/link";
import { AdminGlance, AdminSection } from "@/components/admin/ui";
import { CashMovementForm, CloseShiftForm, VoidSaleButton } from "@/components/admin/pos/shift-controls";
import { formatAccraWhen } from "@/lib/accra-time";
import { formatGhs } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/wholesale-credit";
import { CASH_MOVEMENT_LABEL, type ShiftSale, type ShiftSummary } from "@/server/pos/shifts";

function varianceText(variance: number) {
  if (variance === 0) return "Matches";
  return `${variance > 0 ? "Over" : "Short"} ${formatGhs(Math.abs(variance))}`;
}

export function ShiftReport({
  summary,
  sales,
  viewer,
}: {
  summary: ShiftSummary;
  sales: ShiftSale[];
  viewer: { userId: string; canApprove: boolean; canManage: boolean; canReadOrders: boolean };
}) {
  const open = summary.status === "open";
  const ownTill = summary.cashierUserId === viewer.userId;
  const showExpected = !open || viewer.canManage;
  const canAct = open && (ownTill || viewer.canManage);
  const cash = summary.takings.find((row) => row.method === "cash")?.amount ?? 0;

  return (
    <div className="space-y-5">
      <AdminGlance
        className="mt-0"
        items={[
          { label: "Sales", value: summary.salesCount },
          { label: "Sold", value: formatGhs(summary.salesTotal) },
          { label: "Cash taken", value: formatGhs(cash) },
          showExpected
            ? {
                label: open ? "Drawer should hold" : "Counted",
                value: formatGhs(open ? summary.expectedCash : (summary.countedCash ?? 0)),
              }
            : { label: "Float", value: formatGhs(summary.openingFloat) },
        ]}
      />

      {!open && summary.variance != null ? (
        <AdminSection title="Till count" hint={summary.closedAt ? `Closed ${formatAccraWhen(summary.closedAt)}${summary.closedByName ? ` by ${summary.closedByName}` : ""}` : undefined}>
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Drawer should hold</dt>
              <dd className="tabular-nums">{formatGhs(summary.expectedCash)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Counted</dt>
              <dd className="tabular-nums">{formatGhs(summary.countedCash ?? 0)}</dd>
            </div>
            <div className={`flex justify-between gap-3 font-medium ${summary.variance !== 0 ? "text-accent" : ""}`}>
              <dt>Difference</dt>
              <dd className="tabular-nums">{varianceText(summary.variance)}</dd>
            </div>
          </dl>
          {summary.notes ? <p className="mt-3 text-sm text-muted">Note: {summary.notes}</p> : null}
        </AdminSection>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-2">
        <AdminSection title="Money taken" hint={`Float ${formatGhs(summary.openingFloat)} at ${formatAccraWhen(summary.openedAt)}`}>
          {summary.takings.length === 0 ? (
            <p className="text-sm text-muted">Nothing taken yet.</p>
          ) : (
            <dl className="space-y-1 text-sm">
              {summary.takings.map((row) => (
                <div key={row.method} className="flex justify-between gap-3">
                  <dt>
                    {paymentMethodLabel(row.method)} <span className="text-muted">· {row.count}</span>
                  </dt>
                  <dd className="tabular-nums">{formatGhs(row.amount)}</dd>
                </div>
              ))}
            </dl>
          )}
          {summary.onAccount > 0 ? (
            <p className="mt-3 text-sm text-muted">Put on wholesale accounts: {formatGhs(summary.onAccount)}</p>
          ) : null}
          {summary.voidCount > 0 ? (
            <p className="mt-1 text-sm text-muted">
              Voided: {summary.voidCount} {summary.voidCount === 1 ? "sale" : "sales"}, {formatGhs(summary.voidTotal)}
            </p>
          ) : null}
        </AdminSection>

        <AdminSection title="Cash in and out of the drawer">
          {summary.movements.length > 0 ? (
            <ul className="mb-4 divide-y divide-border text-sm">
              {summary.movements.map((movement) => (
                <li key={movement.id} className="flex justify-between gap-3 py-2">
                  <span>
                    {CASH_MOVEMENT_LABEL[movement.kind]} · {movement.reason}
                    <span className="block text-xs text-muted">
                      {movement.actorName} · {formatAccraWhen(movement.createdAt)}
                      {movement.approved ? " · approved" : ""}
                    </span>
                  </span>
                  <span className="tabular-nums">
                    {movement.kind === "pay_in" ? "+" : "−"}
                    {formatGhs(movement.amount)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mb-4 text-sm text-muted">No cash moved in or out.</p>
          )}
          {canAct ? <CashMovementForm shiftId={summary.id} canApprove={viewer.canApprove} /> : null}
        </AdminSection>
      </div>

      <AdminSection title="Sales this shift" hint="Walk-in sales can be voided until the till is closed.">
        {sales.length === 0 ? (
          <p className="text-sm text-muted">No sales yet.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {sales.map((sale) => {
              const label = sale.invoiceNumber ?? sale.publicRef;
              const voided = sale.status === "cancelled";
              return (
                <li key={sale.orderId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                  <span className={voided ? "text-muted line-through" : ""}>
                    {viewer.canReadOrders ? (
                      <Link href={`/admin/orders/${sale.orderId}`} className="hover:text-accent">
                        {label}
                      </Link>
                    ) : (
                      label
                    )}
                    <span className="block text-xs text-muted">
                      {formatAccraWhen(sale.createdAt)} · {sale.customer}
                      {sale.methods.length > 0 ? ` · ${sale.methods.map(paymentMethodLabel).join(", ")}` : ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-3">
                    {voided ? <span className="text-xs text-accent">Voided</span> : null}
                    <a
                      href={`/admin/orders/${sale.orderId}/receipt`}
                      target="_blank"
                      rel="noopener"
                      className="min-h-11 content-center text-sm text-muted hover:text-accent"
                    >
                      Receipt
                    </a>
                    <span className="tabular-nums">{formatGhs(sale.total)}</span>
                  </span>
                  {sale.voidable && canAct ? (
                    <VoidSaleButton orderId={sale.orderId} label={label} total={sale.total} canApprove={viewer.canApprove} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </AdminSection>

      {canAct ? (
        <AdminSection
          title="Close the till"
          hint={
            showExpected
              ? `The drawer should hold ${formatGhs(summary.expectedCash)}.`
              : "Count the drawer first. You will see whether it matches once you close."
          }
        >
          <CloseShiftForm shiftId={summary.id} ownTill={ownTill} />
        </AdminSection>
      ) : null}
    </div>
  );
}
