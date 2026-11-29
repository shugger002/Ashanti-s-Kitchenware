import Link from "next/link";
import { notFound } from "next/navigation";
import { damageStockAction } from "@/app/admin/inventory/actions";
import { adminButton, AdminPageHeader, AdminSection, BackLink } from "@/components/admin/ui";
import { formatAccraWhen } from "@/lib/accra-time";
import { stockMoveLabel } from "@/lib/stock-move";
import { requirePermission } from "@/server/auth/authorize";
import { isUuid } from "@/lib/utils";
import { listInventory, listMovements } from "@/server/inventory/service";

function signed(value: number) {
  if (value > 0) return `+${value}`;
  return String(value);
}

export default async function StockHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { id } = await params;
  const { error } = await searchParams;
  if (!isUuid(id)) notFound();
  const [, rows, movements] = await Promise.all([requirePermission("inventory.write"), listInventory(), listMovements(id)]);
  const row = rows.find((item) => item.id === id);
  if (!row) notFound();
  const title = row.variantName ? `${row.productName}, ${row.variantName}` : row.productName;

  return (
    <div>
      <BackLink href="/admin/inventory">Stock</BackLink>
      <AdminPageHeader
        title={title}
        description={`${row.sku}. ${row.onHand} on the shelf, ${row.reserved} held by unpaid orders, ${row.available} free to sell.`}
        action={
          <Link href={`/admin/products/${row.productId}`} className="inline-flex h-12 items-center text-sm text-accent">
            Open this piece
          </Link>
        }
      />
      {error ? (
        <p className="mt-4 border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent" role="alert">
          {error}
        </p>
      ) : null}

      <form action={damageStockAction} className="mt-6 max-w-xl">
        <AdminSection title="Damaged" hint="Takes the pieces off the shelf. They are not put back. Say what happened.">
          <input type="hidden" name="inventoryId" value={row.id} />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <label className="text-sm">
              How many
              <input name="qty" type="number" min={1} required className="input mt-1 w-28" />
            </label>
            <label className="block flex-1 text-sm">
              Why
              <input name="reason" required placeholder="Cracked in the shop" className="input mt-1" />
            </label>
            <button className={adminButton()} type="submit">
              Record damaged
            </button>
          </div>
        </AdminSection>
      </form>

      <AdminSection className="mt-8" title="History" hint="Every change, who made it, and the shelf count before and after.">
        {movements.length === 0 ? (
          <p className="text-sm text-muted">Nothing has changed this count yet.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {movements.map((move) => (
              <li key={move.id} className="py-3">
                <p>
                  <span className="font-medium">{stockMoveLabel(move.source)}</span>
                  {move.deltaOnHand !== 0 ? <span className="tabular-nums"> · {signed(move.deltaOnHand)} on the shelf</span> : null}
                  {move.deltaReserved !== 0 ? <span className="tabular-nums"> · {signed(move.deltaReserved)} held</span> : null}
                </p>
                <p className="mt-1 text-muted">
                  {formatAccraWhen(move.createdAt)}
                  {move.actorName ? ` · ${move.actorName}` : ""}
                  {move.onHandBefore != null && move.onHandAfter != null
                    ? ` · ${move.onHandBefore} → ${move.onHandAfter}`
                    : ""}
                </p>
                {move.reason ? <p className="mt-1">{move.reason}</p> : null}
                {move.orderId ? (
                  <p className="mt-1">
                    <Link href={`/admin/orders/${move.orderId}`} className="text-accent">
                      Open the order
                    </Link>
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </AdminSection>
    </div>
  );
}
