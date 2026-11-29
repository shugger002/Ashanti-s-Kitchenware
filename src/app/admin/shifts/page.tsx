import type { Metadata } from "next";
import Link from "next/link";
import { AdminGlance, AdminPageHeader, AdminTable, EmptyState, MobileCards, StatusPill } from "@/components/admin/ui";
import { buttonClass } from "@/components/ui/button";
import { formatAccraWhen } from "@/lib/accra-time";
import { formatGhs } from "@/lib/money";
import { cn } from "@/lib/utils";
import { requirePermission } from "@/server/auth/authorize";
import { listShifts } from "@/server/pos/shifts";

export const metadata: Metadata = { title: "Shifts" };

function difference(variance: number | null) {
  if (variance == null) return "—";
  if (variance === 0) return "Matches";
  return `${variance > 0 ? "Over" : "Short"} ${formatGhs(Math.abs(variance))}`;
}

export default async function ShiftsPage({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  await requirePermission("shifts.manage");
  const params = await searchParams;
  const status = params.status === "open" || params.status === "closed" ? params.status : "all";
  const shifts = await listShifts({ status });
  const open = shifts.filter((shift) => shift.status === "open").length;
  const off = shifts.filter((shift) => shift.variance != null && shift.variance !== 0).length;
  const chips = [
    { value: "all", label: "All" },
    { value: "open", label: "Open now" },
    { value: "closed", label: "Closed" },
  ];

  return (
    <div>
      <AdminPageHeader
        title="Shifts"
        description="Every till session: the float, what was sold, and whether the cash count matched."
      />
      <AdminGlance
        items={[
          { label: "Shown", value: shifts.length },
          { href: "/admin/shifts?status=open", label: "Open now", value: open },
          { label: "Count was off", value: off, warn: off > 0 },
        ]}
      />
      <div className="mt-4 flex flex-wrap gap-2">
        {chips.map((chip) => (
          <Link
            key={chip.value}
            href={chip.value === "all" ? "/admin/shifts" : `/admin/shifts?status=${chip.value}`}
            className={cn(
              buttonClass("ghost", "h-10 min-h-10 px-3 text-sm"),
              status === chip.value && "bg-foreground text-background hover:bg-foreground",
            )}
          >
            {chip.label}
          </Link>
        ))}
      </div>

      {shifts.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No shifts yet" body="A shift starts when someone opens the till with a float." />
        </div>
      ) : (
        <>
          <MobileCards>
            {shifts.map((shift) => (
              <li key={shift.id}>
                <Link href={`/admin/shifts/${shift.id}`} className="admin-panel block p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-medium">{shift.cashierName}</p>
                      <p className="text-sm text-muted">{formatAccraWhen(shift.openedAt)}</p>
                    </div>
                    <StatusPill value={shift.status} tone={shift.status === "open" ? "attention" : "muted"} label={shift.status === "open" ? "Open" : "Closed"} />
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <dt className="text-xs text-muted">Sold</dt>
                      <dd className="tabular-nums">
                        {formatGhs(shift.salesTotal)} · {shift.salesCount}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">Count</dt>
                      <dd className={cn("tabular-nums", shift.variance ? "text-accent" : "")}>{difference(shift.variance)}</dd>
                    </div>
                  </dl>
                </Link>
              </li>
            ))}
          </MobileCards>
          <AdminTable className="mt-4">
            <thead>
              <tr className="border-b border-border text-xs uppercase tracking-[0.12em] text-muted">
                <th className="px-4 py-3 font-medium">Cashier</th>
                <th className="px-4 py-3 font-medium">Opened</th>
                <th className="px-4 py-3 font-medium">Closed</th>
                <th className="px-4 py-3 text-right font-medium">Sales</th>
                <th className="px-4 py-3 text-right font-medium">Float</th>
                <th className="px-4 py-3 text-right font-medium">Expected</th>
                <th className="px-4 py-3 text-right font-medium">Counted</th>
                <th className="px-4 py-3 text-right font-medium">Difference</th>
              </tr>
            </thead>
            <tbody>
              {shifts.map((shift) => (
                <tr key={shift.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3">
                    <Link href={`/admin/shifts/${shift.id}`} className="font-medium hover:text-accent">
                      {shift.cashierName}
                    </Link>
                  </td>
                  <td className="px-4 py-3">{formatAccraWhen(shift.openedAt)}</td>
                  <td className="px-4 py-3">
                    {shift.closedAt ? formatAccraWhen(shift.closedAt) : <StatusPill value="open" tone="attention" label="Open" />}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatGhs(shift.salesTotal)} <span className="text-muted">· {shift.salesCount}</span>
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{formatGhs(shift.openingFloat)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{shift.expectedCash == null ? "—" : formatGhs(shift.expectedCash)}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{shift.countedCash == null ? "—" : formatGhs(shift.countedCash)}</td>
                  <td className={cn("px-4 py-3 text-right tabular-nums", shift.variance ? "text-accent" : "")}>
                    {difference(shift.variance)}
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
