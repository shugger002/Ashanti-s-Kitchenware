export const PAPERS = ["58", "80", "a4"] as const;
export type Paper = (typeof PAPERS)[number];
export type ReceiptKind = "receipt" | "invoice";

export const PAPER_LABEL: Record<Paper, string> = {
  "58": "58 mm roll",
  "80": "80 mm roll",
  a4: "A4 page",
};

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,64}$/;

export function isReceiptToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

export function paperFor(kind: ReceiptKind, requested: string | undefined): Paper {
  if (requested && (PAPERS as readonly string[]).includes(requested)) return requested as Paper;
  return kind === "invoice" ? "a4" : "80";
}

/** Keeps the last three digits so the customer recognises their number on a shared link. */
export function maskPhone(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length < 6) return null;
  return `••• ••• ${digits.slice(-3)}`;
}

export function maskReference(reference: string | null | undefined): string | null {
  const text = (reference ?? "").trim();
  if (!text) return null;
  return text.length <= 4 ? text : `…${text.slice(-4)}`;
}

export function receiptPath(token: string, paper?: Paper): string {
  return paper ? `/receipt/${token}?paper=${paper}` : `/receipt/${token}`;
}

export function receiptShareText(input: {
  kind: ReceiptKind;
  shopName: string;
  number: string;
  total: string;
  url: string;
  balance?: string | null;
  dueDate?: string | null;
}): string {
  const lines =
    input.kind === "invoice"
      ? [`${input.shopName} invoice ${input.number} for ${input.total}.`]
      : [`Thank you for shopping at ${input.shopName}. Your receipt ${input.number} for ${input.total}:`];
  if (input.kind === "invoice" && input.balance) {
    lines.push(input.dueDate ? `Still to pay: ${input.balance}, due ${input.dueDate}.` : `Still to pay: ${input.balance}.`);
  }
  lines.push(input.url);
  return lines.join("\n");
}

export function whatsAppShareHref(text: string, internationalDigits?: string | null): string {
  const to = internationalDigits && internationalDigits.length >= 11 ? internationalDigits : "";
  return `https://wa.me/${to}?text=${encodeURIComponent(text)}`;
}
