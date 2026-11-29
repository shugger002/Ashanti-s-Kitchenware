import { parseMoney } from "@/lib/money";
import type { BasketLine, PricedLine, PricingProduct } from "@/lib/wholesale-pricing";

export type TillVariant = {
  id: string;
  name: string;
  sku: string;
  priceOverride: number | null;
  available: number;
};

/** One product as the till sees it. Cost price is left out so it never reaches the browser. */
export type TillProduct = Omit<PricingProduct, "variants" | "costPrice"> & {
  costPrice: null;
  category: string | null;
  imageUrl: string | null;
  /** Stock for a product sold without colours; null when the product has colours. */
  available: number | null;
  variants: TillVariant[];
};

/** A wholesale customer as the till sees them. */
export type TillCustomer = {
  id: string;
  businessName: string;
  contactName: string;
  phone: string;
  status: string;
  creditLimit: number;
  creditLeft: number;
  owed: number;
  overdueCount: number;
  unappliedCredit: number;
  paymentTermsDays: number;
};

export const TILL_METHODS = ["cash", "momo", "card"] as const;
export type TillMethod = (typeof TILL_METHODS)[number];

/** The pricing view of till products, for showing prices before the server re-prices. */
export function tillPricingCatalog(products: TillProduct[]): Map<string, PricingProduct> {
  return new Map(
    products.map((product) => [
      product.productId,
      {
        ...product,
        variants: Object.fromEntries(
          product.variants.map((variant) => [
            variant.id,
            { name: variant.name, sku: variant.sku, priceOverride: variant.priceOverride },
          ]),
        ),
      },
    ]),
  );
}

export function lineKey(line: Pick<BasketLine, "productId" | "variantId">) {
  return `${line.productId}:${line.variantId ?? ""}`;
}

/** Units on the shelf that can be sold now for this product or colour. */
export function availableFor(product: TillProduct, variantId: string | null): number {
  if (variantId) return product.variants.find((variant) => variant.id === variantId)?.available ?? 0;
  return product.available ?? 0;
}

/** Finds the product or colour whose SKU was typed or scanned. */
export function findBySku(
  products: TillProduct[],
  code: string,
): { product: TillProduct; variantId: string | null } | null {
  const wanted = code.trim().toLowerCase();
  if (!wanted) return null;
  for (const product of products) {
    const variant = product.variants.find((v) => v.sku.toLowerCase() === wanted);
    if (variant) return { product, variantId: variant.id };
    if (product.sku.toLowerCase() === wanted && product.variants.length === 0) return { product, variantId: null };
  }
  return null;
}

export function searchTill(products: TillProduct[], text: string, category: string | null): TillProduct[] {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return products.filter((product) => {
    if (category && product.category !== category) return false;
    if (words.length === 0) return true;
    const haystack = [product.name, product.sku, product.category ?? "", ...product.variants.flatMap((v) => [v.name, v.sku])]
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Change owed for cash; null when the cash handed over does not cover the total. */
export function cashChange(total: number, tendered: number): number | null {
  if (!Number.isFinite(tendered)) return null;
  const change = Math.round(tendered * 100) - Math.round(total * 100);
  return change < 0 ? null : change / 100;
}

/** Likely notes a customer hands over: the exact amount, then round amounts above it. */
export function quickTenders(total: number): number[] {
  if (total <= 0) return [];
  const exact = parseMoney(total);
  const options = new Set<number>([exact]);
  for (const step of [5, 10, 20, 50, 100, 200]) {
    const rounded = Math.ceil(exact / step) * step;
    if (rounded > exact) options.add(rounded);
    if (options.size >= 4) break;
  }
  return [...options].sort((a, b) => a - b);
}

export type PriceChange = { productId: string; variantId: string | null; unitPrice: number };

export type AdjustedLine = PricedLine & { listUnitPrice: number; overridden: boolean };

export type AdjustedBasket = {
  lines: AdjustedLine[];
  subtotal: number;
  discount: number;
  total: number;
  /** True when a price was changed or a discount given, so a reason is needed. */
  adjusted: boolean;
  priceChanges: PriceChange[];
};

const cents = (value: number) => Math.round(value * 100);

/**
 * Applies a cashier's price changes and a basket discount to priced lines. The till and the
 * server both use this, so the total the customer is shown is the total that gets saved.
 */
export function applyAdjustments(lines: PricedLine[], changes: PriceChange[] = [], discount = 0): AdjustedBasket {
  const byKey = new Map(changes.map((change) => [lineKey(change), change]));
  const applied: PriceChange[] = [];
  const adjustedLines = lines.map((line) => {
    const change = byKey.get(lineKey(line));
    if (!change) return { ...line, listUnitPrice: line.unitPrice, overridden: false };
    const unit = Number(change.unitPrice);
    if (!Number.isFinite(unit) || unit < 0) throw new Error(`Enter a price of 0 or more for ${line.name}.`);
    if (unit > 1_000_000) throw new Error(`Check the price for ${line.name}. It looks too large.`);
    const unitPrice = cents(unit) / 100;
    if (cents(unitPrice) === cents(line.unitPrice)) return { ...line, listUnitPrice: line.unitPrice, overridden: false };
    applied.push({ productId: line.productId, variantId: line.variantId, unitPrice });
    return {
      ...line,
      listUnitPrice: line.unitPrice,
      unitPrice,
      lineTotal: cents(unitPrice * line.quantity) / 100,
      overridden: true,
    };
  });
  const subtotal = adjustedLines.reduce((sum, line) => sum + cents(line.lineTotal), 0) / 100;
  const off = Number(discount) || 0;
  if (off < 0) throw new Error("A discount cannot be less than 0.");
  if (cents(off) > cents(subtotal)) throw new Error("The discount is more than the basket.");
  const discountAmount = cents(off) / 100;
  return {
    lines: adjustedLines,
    subtotal,
    discount: discountAmount,
    total: (cents(subtotal) - cents(discountAmount)) / 100,
    adjusted: applied.length > 0 || discountAmount > 0,
    priceChanges: applied,
  };
}

/** What a manager approves, in a form that can be compared exactly with what is sold. */
export function adjustmentFingerprint(changes: PriceChange[], discount: number): string {
  const prices = [...changes]
    .map((change) => `${lineKey(change)}=${cents(change.unitPrice)}`)
    .sort()
    .join(",");
  return `d=${cents(discount)};${prices}`;
}
