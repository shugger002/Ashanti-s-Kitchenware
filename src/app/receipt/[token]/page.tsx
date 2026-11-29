import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ReceiptView } from "@/components/receipt/receipt-document";
import { ReceiptToolbar } from "@/components/receipt/receipt-toolbar";
import { paperFor, receiptPath } from "@/lib/receipt";
import { getReceiptByToken, receiptShop } from "@/server/receipts/service";
import { getStorefrontConfig } from "@/server/store/settings";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Your receipt",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function SharedReceiptPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ paper?: string }>;
}) {
  const [{ token }, { paper: requested }] = await Promise.all([params, searchParams]);
  const doc = await getReceiptByToken(token);
  if (!doc) notFound();
  const paper = paperFor(doc.kind, requested);
  const shop = receiptShop((await getStorefrontConfig()).contact);
  return (
    <main className="min-h-screen bg-[#f1ede6] px-3 py-6 text-black print:bg-white print:p-0">
      <ReceiptToolbar paper={paper} basePath={receiptPath(token)} />
      <ReceiptView doc={doc} shop={shop} paper={paper} />
      <p className="mt-6 text-center text-sm print:hidden">
        <Link href="/" className="underline underline-offset-4">
          Visit {shop.name}
        </Link>
      </p>
    </main>
  );
}
