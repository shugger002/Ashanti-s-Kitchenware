import { parseMoney } from "@/lib/money";

export type PricingTier = {
  id: string;
  minQty: number;
  maxQty: number | null;
  unitPrice: number;
};

export type PricingVariant = {
  name: string;
  sku: string;
  priceOverride: number | null;
};

export type PricingProduct = {
  productId: string;
  name: string;
  sku: string;
  price: number;
  salePrice: number | null;
  costPrice: number | null;
  wholesaleEnabled: boolean;
  wholesaleMinQty: number | null;
  unitLabel: string;
  tiers: PricingTier[];
  variants: Record<string, PricingVariant>;
};

export type BasketLine = { productId: string; variantId: string | null; quantity: number };

export type PricingSource = "retail" | "sale" | "variant" | "wholesale_tier";

export type PricedLine = {
  productId: string;
  variantId: string | null;
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  retailUnitPrice: number;
  unitCost: number | null;
  pricingSource: PricingSource;
  tierId: string | null;
  tierLabel: string | null;
  lineTotal: number;
  savings: number;
  /** Wholesale basket, but this product's total quantity is under its wholesale minimum. */
  belowWholesaleMinimum: boolean;
  /** Units of this product across the whole basket, the number its tier was picked from. */
  productQuantity: number;
};

export type PricedBasket = {
  lines: PricedLine[];
  subtotal: number;
  savings: number;
};

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PricingError";
  }
}

export function tierLabel(tier: Pick<PricingTier, "minQty" | "maxQty">, unitLabel = "piece") {
  const unit = unitLabel === "piece" ? "" : ` ${unitLabel}s`;
  return tier.maxQty == null ? `${tier.minQty}+${unit}` : `${tier.minQty}–${tier.maxQty}${unit}`;
}

/** The shelf price a walk-in customer pays, matching online checkout. */
export function retailUnit(product: PricingProduct, variantId: string | null): { unit: number; source: PricingSource } {
  if (variantId) {
    const variant = product.variants[variantId];
    if (!variant) throw new PricingError(`That option of ${product.name} is not available.`);
    if (variant.priceOverride != null) return { unit: parseMoney(variant.priceOverride), source: "variant" };
  }
  if (product.salePrice != null) return { unit: parseMoney(product.salePrice), source: "sale" };
  return { unit: parseMoney(product.price), source: "retail" };
}

export function findTier(tiers: PricingTier[], quantity: number): PricingTier | null {
  return tiers.find((tier) => quantity >= tier.minQty && (tier.maxQty == null || quantity <= tier.maxQty)) ?? null;
}

/**
 * Prices a basket. Retail baskets use the shelf price. Wholesale baskets pick each product's tier
 * from that product's total quantity across all its lines and colours, so splitting a line never
 * changes the price.
 */
export function priceBasket(
  mode: "retail" | "wholesale",
  lines: BasketLine[],
  catalog: Map<string, PricingProduct>,
): PricedBasket {
  const totals = new Map<string, number>();
  for (const line of lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 9999) {
      throw new PricingError("Each quantity must be a whole number from 1 to 9999.");
    }
    totals.set(line.productId, (totals.get(line.productId) ?? 0) + line.quantity);
  }

  const priced = lines.map((line): PricedLine => {
    const product = catalog.get(line.productId);
    if (!product) throw new PricingError("One of these products is no longer for sale.");
    const retail = retailUnit(product, line.variantId);
    const variant = line.variantId ? product.variants[line.variantId] : null;
    const productQuantity = totals.get(line.productId) ?? line.quantity;
    const base = {
      productId: line.productId,
      variantId: line.variantId,
      name: variant ? `${product.name}, ${variant.name}` : product.name,
      sku: variant?.sku ?? product.sku,
      quantity: line.quantity,
      retailUnitPrice: retail.unit,
      unitCost: product.costPrice,
      productQuantity,
    };

    let tier: PricingTier | null = null;
    let belowWholesaleMinimum = false;
    if (mode === "wholesale" && product.wholesaleEnabled) {
      if (product.wholesaleMinQty != null && productQuantity < product.wholesaleMinQty) {
        belowWholesaleMinimum = true;
      } else {
        tier = findTier(product.tiers, productQuantity);
      }
    }

    const unitPrice = tier ? parseMoney(tier.unitPrice) : retail.unit;
    const lineTotal = parseMoney(unitPrice * line.quantity);
    const savings = tier ? Math.max(0, parseMoney((retail.unit - unitPrice) * line.quantity)) : 0;
    return {
      ...base,
      unitPrice,
      pricingSource: tier ? "wholesale_tier" : retail.source,
      tierId: tier?.id ?? null,
      tierLabel: tier ? tierLabel(tier, product.unitLabel) : null,
      lineTotal,
      savings,
      belowWholesaleMinimum,
    };
  });

  return {
    lines: priced,
    subtotal: parseMoney(priced.reduce((sum, line) => sum + line.lineTotal, 0)),
    savings: parseMoney(priced.reduce((sum, line) => sum + line.savings, 0)),
  };
}

export type TierDraft = { id?: string; minQty: number; maxQty: number | null; unitPrice: number; isActive: boolean };

/** Checks a product's tier list before it reaches the database, with messages staff can act on. */
export function validateTiers(rows: TierDraft[]): string | null {
  for (const row of rows) {
    if (!Number.isInteger(row.minQty) || row.minQty < 1) return "Each tier needs a starting quantity of 1 or more.";
    if (row.maxQty != null && (!Number.isInteger(row.maxQty) || row.maxQty < row.minQty)) {
      return `The tier starting at ${row.minQty} ends before it starts.`;
    }
    if (!Number.isFinite(row.unitPrice) || row.unitPrice < 0) return `The tier starting at ${row.minQty} needs a price.`;
  }
  const active = rows.filter((row) => row.isActive).sort((a, b) => a.minQty - b.minQty);
  for (let i = 1; i < active.length; i += 1) {
    const previous = active[i - 1];
    if (previous.maxQty == null || previous.maxQty >= active[i].minQty) {
      return `Tiers ${tierLabel(previous)} and ${tierLabel(active[i])} overlap. Each quantity may match only one tier.`;
    }
  }
  return null;
}
