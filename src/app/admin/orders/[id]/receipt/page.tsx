import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ReceiptView, documentTitle, formatDueDate } from "@/components/receipt/receipt-document";
import { ReceiptToolbar } from "@/components/receipt/receipt-toolbar";
import { buttonClass } from "@/components/ui/button";
import { formatGhs } from "@/lib/money";
import { ghanaInternationalMsisdn } from "@/lib/phone-gh";
import { paperFor, receiptPath, receiptShareText, whatsAppShareHref } from "@/lib/receipt";
import { requireUser } from "@/server/auth/authorize";
import { deskHome, hasPermission } from "@/server/auth/types";
import { getAppUrl } from "@/server/env";
import { getReceiptForStaff, receiptShop } from "@/server/receipts/service";
import { getStorefrontConfig } from "@/server/store/settings";
import { createReceiptLinkAction } from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Receipt", robots: { index: false, follow: false } };

export default async function StaffReceiptPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ paper?: string; print?: string; error?: string }>;
}) {
  const user = await requireUser();
  const [{ id }, { paper: requested, print, error }] = await Promise.all([params, searchParams]);
  const canReadOrders = hasPermission(user.roles, "orders.read");
  if (!canReadOrders && !hasPermission(user.roles, "pos.sell")) redirect(deskHome(user.roles));
  const doc = await getReceiptForStaff(id);
  if (!doc || (!canReadOrders && doc.channel === "online")) notFound();

  const paper = paperFor(doc.kind, requested);
  const shop = receiptShop((await getStorefrontConfig()).contact);
  const shareUrl = doc.token ? `${getAppUrl()}${receiptPath(doc.token)}` : null;
  const number = doc.invoiceNumber ?? doc.publicRef;
  const whatsAppHref = shareUrl
    ? whatsAppShareHref(
        receiptShareText({
          kind: doc.kind,
          shopName: shop.name,
          number,
          total: formatGhs(doc.total),
          url: shareUrl,
          balance: doc.balance > 0 ? formatGhs(doc.balance) : null,
          dueDate: formatDueDate(doc.dueDate),
        }),
        ghanaInternationalMsisdn(doc.customer.phone ?? ""),
      )
    : null;
  const canMakeLink = !doc.token && hasPermission(user.roles, "orders.write") && (doc.kind === "invoice" || doc.paymentStatus === "paid");

  return (
    <main className="min-h-screen bg-[#f1ede6] px-3 py-6 text-black print:bg-white print:p-0">
      <h1 className="sr-only">{documentTitle(doc)}</h1>
      <ReceiptToolbar
        paper={paper}
        basePath={`/admin/orders/${id}/receipt`}
        autoPrint={print === "1"}
        shareUrl={shareUrl}
        whatsAppHref={whatsAppHref}
        backHref={canReadOrders ? `/admin/orders/${id}` : "/admin/pos"}
      />
      {error ? (
        <p className="mx-auto mb-4 max-w-[210mm] border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent print:hidden" role="alert">
          {error}
        </p>
      ) : null}
      {canMakeLink ? (
        <form action={createReceiptLinkAction} className="mx-auto mb-5 flex max-w-[210mm] flex-wrap items-center gap-3 print:hidden">
          <input type="hidden" name="orderId" value={id} />
          <input type="hidden" name="paper" value={requested ?? ""} />
          <button type="submit" className={buttonClass("secondary", "h-11 min-h-11")}>
            Make a share link
          </button>
          <span className="text-sm text-muted">Creates a private link you can send the customer. Their phone number is hidden on it.</span>
        </form>
      ) : null}
      <ReceiptView doc={doc} shop={shop} paper={paper} />
    </main>
  );
}
