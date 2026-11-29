import assert from "node:assert/strict";
import { test } from "node:test";
import { priceBasket, PricingError, validateTiers, type PricingProduct } from "./wholesale-pricing";

function pot(overrides: Partial<PricingProduct> = {}): PricingProduct {
  return {
    productId: "pot",
    name: "Cooking pot",
    sku: "AK-POT",
    price: 120,
    salePrice: null,
    costPrice: 70,
    wholesaleEnabled: true,
    wholesaleMinQty: null,
    unitLabel: "piece",
    tiers: [
      { id: "t1", minQty: 1, maxQty: 4, unitPrice: 120 },
      { id: "t5", minQty: 5, maxQty: 9, unitPrice: 110 },
      { id: "t10", minQty: 10, maxQty: 19, unitPrice: 100 },
      { id: "t20", minQty: 20, maxQty: null, unitPrice: 90 },
    ],
    variants: {
      red: { name: "Red", sku: "AK-POT-RED", priceOverride: null },
      blue: { name: "Blue", sku: "AK-POT-BLUE", priceOverride: 125 },
    },
    ...overrides,
  };
}

const catalog = (product = pot()) => new Map([[product.productId, product]]);

test("each quantity lands on its tier, including the edges", () => {
  const cases: [number, number, string][] = [
    [1, 120, "t1"],
    [4, 120, "t1"],
    [5, 110, "t5"],
    [9, 110, "t5"],
    [10, 100, "t10"],
    [19, 100, "t10"],
    [20, 90, "t20"],
    [500, 90, "t20"],
  ];
  for (const [quantity, unit, tier] of cases) {
    const line = priceBasket("wholesale", [{ productId: "pot", variantId: null, quantity }], catalog()).lines[0];
    assert.equal(line.unitPrice, unit, `qty ${quantity}`);
    assert.equal(line.tierId, tier, `qty ${quantity}`);
    assert.equal(line.lineTotal, unit * quantity);
  }
});

test("retail baskets ignore tiers and keep the shelf price", () => {
  const basket = priceBasket("retail", [{ productId: "pot", variantId: null, quantity: 25 }], catalog());
  assert.equal(basket.lines[0].unitPrice, 120);
  assert.equal(basket.lines[0].pricingSource, "retail");
  assert.equal(basket.subtotal, 3000);
});

test("retail uses the sale price, then a colour's own price, like online checkout", () => {
  const onSale = catalog(pot({ salePrice: 99 }));
  assert.equal(priceBasket("retail", [{ productId: "pot", variantId: null, quantity: 1 }], onSale).lines[0].unitPrice, 99);
  const blue = priceBasket("retail", [{ productId: "pot", variantId: "blue", quantity: 1 }], onSale).lines[0];
  assert.equal(blue.unitPrice, 125);
  assert.equal(blue.pricingSource, "variant");
});

test("split lines and colours of one product share the tier of their total", () => {
  const basket = priceBasket(
    "wholesale",
    [
      { productId: "pot", variantId: "red", quantity: 6 },
      { productId: "pot", variantId: "blue", quantity: 4 },
      { productId: "pot", variantId: "red", quantity: 2 },
    ],
    catalog(),
  );
  for (const line of basket.lines) {
    assert.equal(line.unitPrice, 100);
    assert.equal(line.productQuantity, 12);
  }
  assert.equal(basket.subtotal, 1200);
});

test("savings are shown against the shelf price", () => {
  const basket = priceBasket("wholesale", [{ productId: "pot", variantId: null, quantity: 20 }], catalog());
  assert.equal(basket.savings, 600);
  assert.equal(basket.lines[0].tierLabel, "20+");
});

test("below the wholesale minimum the shelf price applies and is flagged", () => {
  const line = priceBasket(
    "wholesale",
    [{ productId: "pot", variantId: null, quantity: 8 }],
    catalog(pot({ wholesaleMinQty: 10 })),
  ).lines[0];
  assert.equal(line.unitPrice, 120);
  assert.equal(line.belowWholesaleMinimum, true);
  assert.equal(line.tierId, null);
});

test("products not sold wholesale keep the shelf price in a wholesale basket", () => {
  const line = priceBasket(
    "wholesale",
    [{ productId: "pot", variantId: null, quantity: 30 }],
    catalog(pot({ wholesaleEnabled: false })),
  ).lines[0];
  assert.equal(line.unitPrice, 120);
  assert.equal(line.pricingSource, "retail");
});

test("unknown products, unknown colours and bad quantities are refused", () => {
  assert.throws(() => priceBasket("retail", [{ productId: "nope", variantId: null, quantity: 1 }], catalog()), PricingError);
  assert.throws(() => priceBasket("retail", [{ productId: "pot", variantId: "green", quantity: 1 }], catalog()), PricingError);
  assert.throws(() => priceBasket("retail", [{ productId: "pot", variantId: null, quantity: 0 }], catalog()), PricingError);
  assert.throws(() => priceBasket("retail", [{ productId: "pot", variantId: null, quantity: 1.5 }], catalog()), PricingError);
});

test("money is rounded to pesewas", () => {
  const line = priceBasket(
    "wholesale",
    [{ productId: "pot", variantId: null, quantity: 3 }],
    catalog(pot({ tiers: [{ id: "x", minQty: 1, maxQty: null, unitPrice: 33.333 }] })),
  ).lines[0];
  assert.equal(line.unitPrice, 33.33);
  assert.equal(line.lineTotal, 99.99);
});

test("tier lists with overlaps or backwards ranges are refused before saving", () => {
  assert.match(
    validateTiers([
      { minQty: 1, maxQty: 10, unitPrice: 100, isActive: true },
      { minQty: 10, maxQty: null, unitPrice: 90, isActive: true },
    ]) ?? "",
    /overlap/,
  );
  assert.match(
    validateTiers([
      { minQty: 1, maxQty: null, unitPrice: 100, isActive: true },
      { minQty: 50, maxQty: null, unitPrice: 90, isActive: true },
    ]) ?? "",
    /overlap/,
  );
  assert.match(validateTiers([{ minQty: 10, maxQty: 5, unitPrice: 100, isActive: true }]) ?? "", /ends before/);
  assert.match(validateTiers([{ minQty: 0, maxQty: null, unitPrice: 100, isActive: true }]) ?? "", /1 or more/);
  assert.equal(
    validateTiers([
      { minQty: 1, maxQty: 4, unitPrice: 120, isActive: true },
      { minQty: 5, maxQty: null, unitPrice: 100, isActive: true },
      { minQty: 2, maxQty: 3, unitPrice: 1, isActive: false },
    ]),
    null,
  );
});
