import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdminPageHeader, BackLink, StatusPill } from "@/components/admin/ui";
import { ShiftReport } from "@/components/admin/pos/shift-report";
import { formatAccraWhen } from "@/lib/accra-time";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getShiftSummary, listShiftSales } from "@/server/pos/shifts";

export const metadata: Metadata = { title: "Shift" };

export default async function ShiftPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePermission("shifts.manage");
  const { id } = await params;
  const [summary, sales] = await Promise.all([getShiftSummary(id), listShiftSales(id)]);
  if (!summary) notFound();
  return (
    <div className="space-y-6">
      <BackLink href="/admin/shifts">Shifts</BackLink>
      <AdminPageHeader
        title={`${summary.cashierName}'s till`}
        description={`Opened ${formatAccraWhen(summary.openedAt)}${summary.closedAt ? `, closed ${formatAccraWhen(summary.closedAt)}` : ""}`}
        action={
          <StatusPill
            value={summary.status}
            tone={summary.status === "open" ? "attention" : "muted"}
            label={summary.status === "open" ? "Open" : "Closed"}
          />
        }
      />
      <ShiftReport
        summary={summary}
        sales={sales}
        viewer={{
          userId: user.id,
          canApprove: hasPermission(user.roles, "pos.approve"),
          canManage: true,
          canReadOrders: hasPermission(user.roles, "orders.read"),
        }}
      />
    </div>
  );
}
