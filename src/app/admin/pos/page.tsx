import type { Metadata } from "next";
import { requirePermission } from "@/server/auth/authorize";
import { loadTillCatalog } from "@/server/pos/catalog";
import { Till } from "@/components/admin/pos/till";

export const metadata: Metadata = { title: "Till" };

export default async function TillPage() {
  const [user, products] = await Promise.all([requirePermission("pos.sell"), loadTillCatalog()]);
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[1.75rem] leading-tight">Till</h1>
        <p className="text-sm text-muted">Walk-in sales. Stock comes off the shelf as soon as a sale is complete.</p>
      </div>
      <Till products={products} cashierName={user.fullName} />
    </div>
  );
}
