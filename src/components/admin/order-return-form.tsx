import { randomUUID } from "node:crypto";
import { createReturnAction } from "@/app/admin/orders/actions";
import { adminButton, AdminSection } from "@/components/admin/ui";
import type { OrderReturnRow, ReturnableLine } from "@/server/orders/returns";
import { formatGhs } from "@/lib/money";
import { formatAccraWhen } from "@/lib/accra-time";

const METHOD_LABEL: Record<string, string> = {
  cash: "Cash from the till",
  momo: "Mobile money",
  card: "Card",
  bank_transfer: "Bank transfer",
  store_credit: "Credit on the account",
  none: "No money back",
};

export function OrderReturnForm({
  orderId,
  lines,
  returns,
  canRefund,
  wholesale,
  error,
}: {
  orderId: string;
  lines: ReturnableLine[];
  returns: OrderReturnRow[];
  canRefund: boolean;
  wholesale: boolean;
  error?: string;
}) {
  const open = lines.filter((line) => line.remaining > 0);
  if (open.length === 0 && returns.length === 0) return null;
  return (
    <div className="space-y-5">
      {returns.length > 0 ? (
        <AdminSection title="Returns" hint="Goods that have already come back.">
          <ul className="divide-y divide-border text-sm">
            {returns.map((row) => (
              <li key={row.id} className="py-3">
                <p>
                  {formatAccraWhen(row.createdAt)} · {METHOD_LABEL[row.refundMethod ?? "none"] ?? "Return"}
                  {row.refundAmount > 0 ? ` · ${formatGhs(row.refundAmount)} back` : ""}
                </p>
                <p className="mt-1 text-muted">{row.reason}</p>
                <ul className="mt-1 text-muted">
                  {row.lines.map((line, index) => (
                    <li key={`${row.id}-${index}`}>
                      {line.quantity} × {line.name} · {line.condition === "damaged" ? "damaged" : "back on the shelf"}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </AdminSection>
      ) : null}
      {open.length > 0 ? (
        <form action={createReturnAction}>
          <AdminSection
            title="Return goods"
            hint="Good items go back on the shelf. Damaged items stay off it. What they still owe comes off first. Cash is handed back from the open till."
          >
            <input type="hidden" name="orderId" value={orderId} />
            <input type="hidden" name="idempotencyKey" value={randomUUID()} />
            {error ? (
              <p className="mb-4 border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent" role="alert">
                {error}
              </p>
            ) : null}
            <ul className="space-y-3">
              {open.map((line) => (
                <li key={line.orderItemId} className="grid gap-2 sm:grid-cols-[1fr_7rem_11rem] sm:items-end">
                  <p className="text-sm">
                    {line.name}
                    <span className="block text-xs text-muted">
                      {line.remaining} of {line.quantity} still out · {line.sku}
                    </span>
                  </p>
                  <label className="block text-sm">
                    Quantity
                    <input
                      name={`qty:${line.orderItemId}`}
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={line.remaining}
                      defaultValue={0}
                      className="input mt-1 h-12 min-h-12 tabular-nums"
                    />
                  </label>
                  <label className="block text-sm">
                    Condition
                    <select name={`cond:${line.orderItemId}`} className="input mt-1 h-12 min-h-12" defaultValue="restock">
                      <option value="restock">Back on the shelf</option>
                      <option value="damaged">Damaged</option>
                    </select>
                  </label>
                </li>
              ))}
            </ul>
            <label className="mt-4 block text-sm">
              Why
              <input name="reason" required className="input mt-1" placeholder="Customer changed their mind" />
            </label>
            <label className="mt-3 block text-sm">
              Money
              <select name="refundMethod" className="input mt-1 h-12 min-h-12" defaultValue={wholesale ? "none" : "cash"}>
                <option value="cash">Cash from the open till</option>
                <option value="momo">Mobile money</option>
                <option value="card">Card</option>
                <option value="bank_transfer">Bank transfer</option>
                {wholesale ? <option value="store_credit">Credit on their account</option> : null}
                <option value="none">No money back</option>
              </select>
            </label>
            {canRefund ? (
              <label className="mt-3 block text-sm">
                Your password
                <input type="password" name="confirmPassword" autoComplete="current-password" className="input mt-1" />
              </label>
            ) : (
              <div className="mt-3 space-y-3">
                <p className="text-sm text-muted">A manager approves the money on this return.</p>
                <label className="block text-sm">
                  Manager email
                  <input name="managerEmail" type="email" autoComplete="off" className="input mt-1" />
                </label>
                <label className="block text-sm">
                  Manager password
                  <input type="password" name="managerPassword" autoComplete="new-password" className="input mt-1" />
                </label>
              </div>
            )}
            <button className={adminButton("mt-4")} type="submit">
              Record the return
            </button>
          </AdminSection>
        </form>
      ) : null}
    </div>
  );
}
