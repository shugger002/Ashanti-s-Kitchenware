import assert from "node:assert/strict";
import test from "node:test";
import {
  adjustmentFingerprint,
  applyAdjustments,
  availableFor,
  cashChange,
  findBySku,
  quickTenders,
  searchTill,
  tillPricingCatalog,
  type TillProduct,
} from "./till";
import { priceBasket } from "./wholesale-pricing";

function product(overrides: Partial<TillProduct>): TillProduct {
  return {
    productId: "p1",
    name: "Stock pot",
    sku: "POT-1",
    price: 100,
    salePrice: null,
    costPrice: null,
    wholesaleEnabled: false,
    wholesaleMinQty: null,
    unitLabel: "piece",
    tiers: [],
    category: "Pots",
    imageUrl: null,
    available: 5,
    variants: [],
    ...overrides,
  };
}

const pot = product({});
const pan = product({
  productId: "p2",
  name: "Frying pan",
  sku: "PAN",
  category: "Pans",
  available: null,
  salePrice: 80,
  variants: [
    { id: "v1", name: "Red", sku: "PAN-RED", priceOverride: null, available: 2 },
    { id: "v2", name: "Black", sku: "PAN-BLK", priceOverride: 95, available: 0 },
  ],
});

test("scanning a code finds the product or the exact colour", () => {
  assert.deepEqual(findBySku([pot, pan], " pot-1 "), { product: pot, variantId: null });
  assert.deepEqual(findBySku([pot, pan], "PAN-RED"), { product: pan, variantId: "v1" });
  assert.equal(findBySku([pot, pan], "PAN"), null, "a product with colours needs a colour code");
  assert.equal(findBySku([pot, pan], ""), null);
});

test("search matches every word, colours and the category filter", () => {
  assert.deepEqual(searchTill([pot, pan], "pan black", null), [pan]);
  assert.deepEqual(searchTill([pot, pan], "", "Pots"), [pot]);
  assert.deepEqual(searchTill([pot, pan], "pot", "Pans"), []);
});

test("stock is read per colour", () => {
  assert.equal(availableFor(pan, "v1"), 2);
  assert.equal(availableFor(pan, "v2"), 0);
  assert.equal(availableFor(pot, null), 5);
});

test("till prices match the shelf: sale price, then colour price", () => {
  const priced = priceBasket(
    "retail",
    [
      { productId: "p2", variantId: "v1", quantity: 2 },
      { productId: "p2", variantId: "v2", quantity: 1 },
      { productId: "p1", variantId: null, quantity: 1 },
    ],
    tillPricingCatalog([pot, pan]),
  );
  assert.deepEqual(
    priced.lines.map((line) => line.unitPrice),
    [80, 95, 100],
  );
  assert.equal(priced.subtotal, 355);
});

test("cash change and quick amounts", () => {
  assert.equal(cashChange(87.5, 100), 12.5);
  assert.equal(cashChange(87.5, 87.5), 0);
  assert.equal(cashChange(87.5, 87.49), null);
  assert.equal(cashChange(10, Number.NaN), null);
  assert.equal(cashChange(0.3, 0.1 + 0.2), 0);
  assert.deepEqual(quickTenders(87.5), [87.5, 90, 100, 200]);
  assert.deepEqual(quickTenders(100), [100, 200]);
  assert.deepEqual(quickTenders(0), []);
});

test("price changes and a discount give the total the customer pays", () => {
  const line = (productId: string, unitPrice: number, quantity: number) => ({
    productId,
    variantId: null,
    name: productId,
    sku: productId,
    quantity,
    unitPrice,
    retailUnitPrice: unitPrice,
    unitCost: null,
    pricingSource: "retail" as const,
    tierId: null,
    tierLabel: null,
    lineTotal: unitPrice * quantity,
    savings: 0,
    belowWholesaleMinimum: false,
    productQuantity: quantity,
  });
  const lines = [line("a", 100, 2), line("b", 45.5, 1)];
  const plain = applyAdjustments(lines);
  assert.equal(plain.total, 245.5);
  assert.equal(plain.adjusted, false);

  const sameAsList = applyAdjustments(lines, [{ productId: "a", variantId: null, unitPrice: 100 }]);
  assert.equal(sameAsList.adjusted, false, "typing the list price is not a change");

  const changed = applyAdjustments(lines, [{ productId: "a", variantId: null, unitPrice: 80 }], 5.5);
  assert.equal(changed.subtotal, 205.5);
  assert.equal(changed.discount, 5.5);
  assert.equal(changed.total, 200);
  assert.equal(changed.lines[0].overridden, true);
  assert.equal(changed.lines[0].listUnitPrice, 100);
  assert.deepEqual(changed.priceChanges, [{ productId: "a", variantId: null, unitPrice: 80 }]);

  assert.throws(() => applyAdjustments(lines, [], 300), /more than the basket/);
  assert.throws(() => applyAdjustments(lines, [{ productId: "a", variantId: null, unitPrice: -1 }]), /0 or more/);
});

test("an approval matches only the exact prices and discount it was given for", () => {
  const a = adjustmentFingerprint(
    [
      { productId: "b", variantId: null, unitPrice: 10 },
      { productId: "a", variantId: "v", unitPrice: 9.99 },
    ],
    5,
  );
  const sameInAnotherOrder = adjustmentFingerprint(
    [
      { productId: "a", variantId: "v", unitPrice: 9.99 },
      { productId: "b", variantId: null, unitPrice: 10 },
    ],
    5,
  );
  assert.equal(a, sameInAnotherOrder);
  assert.notEqual(a, adjustmentFingerprint([{ productId: "b", variantId: null, unitPrice: 10 }], 5));
  assert.notEqual(adjustmentFingerprint([], 5), adjustmentFingerprint([], 6));
});
