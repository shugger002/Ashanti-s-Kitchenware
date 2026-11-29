import type { Metadata } from "next";
import { requirePermission } from "@/server/auth/authorize";
import { hasPermission } from "@/server/auth/types";
import { getAppUrl } from "@/server/env";
import { loadTillCatalog } from "@/server/pos/catalog";
import { listWholesaleCustomers } from "@/server/wholesale/customers";
import { Till } from "@/components/admin/pos/till";
import type { TillCustomer } from "@/lib/till";

export const metadata: Metadata = { title: "Till" };

export default async function TillPage() {
  const [user, products] = await Promise.all([requirePermission("pos.sell"), loadTillCatalog()]);
  const customers: TillCustomer[] | undefined = hasPermission(user.roles, "wholesale.read")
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
        <p className="text-sm text-muted">Stock comes off the shelf as soon as a sale is complete.</p>
      </div>
      <Till products={products} cashierName={user.fullName} customers={customers} appUrl={getAppUrl()} />
    </div>
  );
}
