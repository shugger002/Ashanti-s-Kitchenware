import { buttonClass } from "@/components/ui/button";
import { brand } from "@/config/brand";
import { formatGhs } from "@/lib/money";
import { ghanaInternationalMsisdn } from "@/lib/phone-gh";
import { receiptPath, receiptShareText, whatsAppShareHref, type ReceiptKind } from "@/lib/receipt";

export function TillReceiptActions({
  orderId,
  token,
  appUrl,
  kind,
  number,
  total,
  balance,
  dueDate,
  phone,
}: {
  orderId: string;
  token: string;
  appUrl: string;
  kind: ReceiptKind;
  number: string;
  total: number;
  balance?: number;
  dueDate?: string | null;
  phone?: string | null;
}) {
  const shareHref = token
    ? whatsAppShareHref(
        receiptShareText({
          kind,
          shopName: brand.name,
          number,
          total: formatGhs(total),
          url: `${appUrl}${receiptPath(token)}`,
          balance: balance && balance > 0 ? formatGhs(balance) : null,
          dueDate,
        }),
        ghanaInternationalMsisdn(phone ?? ""),
      )
    : null;
  return (
    <div className="grid grid-cols-2 gap-2">
      <a
        href={`/admin/orders/${orderId}/receipt?print=1`}
        target="_blank"
        rel="noopener"
        className={buttonClass("secondary", "h-12 min-h-12 w-full")}
      >
        Print {kind === "invoice" ? "invoice" : "receipt"}
      </a>
      {shareHref ? (
        <a href={shareHref} target="_blank" rel="noopener noreferrer" className={buttonClass("secondary", "h-12 min-h-12 w-full")}>
          WhatsApp it
        </a>
      ) : null}
    </div>
  );
}
