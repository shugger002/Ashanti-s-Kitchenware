import type { Metadata } from "next";
import Link from "next/link";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getAppUrl } from "@/server/env";
import { loadTillCatalog } from "@/server/pos/catalog";
import { getOpenShift } from "@/server/pos/shifts";
import { listWholesaleCustomers } from "@/server/wholesale/customers";
import { Till } from "@/components/admin/pos/till";
import { OpenShiftForm } from "@/components/admin/pos/shift-controls";
import { formatAccraWhen } from "@/lib/accra-time";
import type { TillCustomer } from "@/lib/till";

export const metadata: Metadata = { title: "Till" };

export default async function TillPage() {
  const user = await requirePermission("pos.sell");
  const shift = await getOpenShift(user.id);
  if (!shift) {
    return (
      <div>
        <div className="mb-4">
          <h1 className="text-[1.75rem] leading-tight">Till</h1>
        </div>
        <OpenShiftForm />
      </div>
    );
  }
  const products = await loadTillCatalog();
  const customers: TillCustomer[] | undefined = hasPermission(user.roles, "pos.wholesale")
    ? (await listWholesaleCustomers({ filter: "all" })).map((c) => ({
        id: c.id,
        businessName: c.businessName,
        contactName: c.contactName,
        phone: c.phone,
        status: c.status,
        creditLimit: c.creditLimit,
        creditLeft: c.creditLeft,
        owed: c.owed,
        overdueCount: c.overdueCount,
        unappliedCredit: c.unappliedCredit,
        paymentTermsDays: c.paymentTermsDays,
      }))
    : undefined;
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[1.75rem] leading-tight">Till</h1>
        <p className="text-sm text-muted">
          Open since {formatAccraWhen(shift.openedAt)} ·{" "}
          <Link href="/admin/pos/shift" className="text-accent hover:underline">
            Cash drawer and close the till
          </Link>
        </p>
      </div>
      <Till
        products={products}
        cashierName={user.fullName}
        customers={customers}
        appUrl={getAppUrl()}
        canApprove={hasPermission(user.roles, "pos.approve")}
      />
    </div>
  );
}
