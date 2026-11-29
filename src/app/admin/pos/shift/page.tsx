import type { Metadata } from "next";
import { AdminPageHeader, BackLink } from "@/components/admin/ui";
import { OpenShiftForm } from "@/components/admin/pos/shift-controls";
import { ShiftReport } from "@/components/admin/pos/shift-report";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getOpenShift, getShiftSummary, listShiftSales } from "@/server/pos/shifts";

export const metadata: Metadata = { title: "This shift" };

export default async function MyShiftPage() {
  const user = await requirePermission("pos.sell");
  const open = await getOpenShift(user.id);
  if (!open) {
    return (
      <div className="space-y-6">
        <BackLink href="/admin/pos">Till</BackLink>
        <AdminPageHeader title="This shift" description="Your till is closed." />
        <OpenShiftForm />
      </div>
    );
  }
  const [summary, sales] = await Promise.all([getShiftSummary(open.id), listShiftSales(open.id)]);
  if (!summary) return null;
  return (
    <div className="space-y-6">
      <BackLink href="/admin/pos">Till</BackLink>
      <AdminPageHeader title="This shift" description={`${summary.cashierName}'s till`} />
      <ShiftReport
        summary={summary}
        sales={sales}
        viewer={{
          userId: user.id,
          canApprove: hasPermission(user.roles, "pos.approve"),
          canManage: hasPermission(user.roles, "shifts.manage"),
          canReadOrders: hasPermission(user.roles, "orders.read"),
        }}
      />
    </div>
  );
}
