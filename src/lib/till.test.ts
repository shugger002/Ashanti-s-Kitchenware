import assert from "node:assert/strict";
import test from "node:test";
import { availableFor, cashChange, findBySku, quickTenders, searchTill, tillPricingCatalog, type TillProduct } from "./till";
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
