import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isReceiptToken,
  maskPhone,
  maskReference,
  paperFor,
  receiptShareText,
  whatsAppShareHref,
} from "@/lib/receipt";

test("receipts default to an 80 mm roll and invoices to A4", () => {
  assert.equal(paperFor("receipt", undefined), "80");
  assert.equal(paperFor("invoice", undefined), "a4");
  assert.equal(paperFor("receipt", "58"), "58");
  assert.equal(paperFor("invoice", "80"), "80");
  assert.equal(paperFor("receipt", "letter"), "80");
});

test("shared receipts hide most of the phone number and payment reference", () => {
  assert.equal(maskPhone("0244123456"), "••• ••• 456");
  assert.equal(maskPhone("+233 24 412 3456"), "••• ••• 456");
  assert.equal(maskPhone(""), null);
  assert.equal(maskPhone("123"), null);
  assert.equal(maskReference("MP240112.1543.C12345"), "…2345");
  assert.equal(maskReference("A1"), "A1");
  assert.equal(maskReference("  "), null);
});

test("receipt tokens must look like the ones the till makes", () => {
  assert.equal(isReceiptToken("q2Lh3m-Vb8_kP0aZx1Yw7tRs"), true);
  assert.equal(isReceiptToken("short"), false);
  assert.equal(isReceiptToken("has spaces in it but is long enough"), false);
  assert.equal(isReceiptToken("../../etc/passwd/../../../../x"), false);
});

test("share text names the balance on an invoice", () => {
  const invoice = receiptShareText({
    kind: "invoice",
    shopName: "Ashanti's Kitchenware",
    number: "INV-1001",
    total: "GH₵1,020.00",
    url: "https://example.test/receipt/abc",
    balance: "GH₵720.00",
    dueDate: "29 Dec 2026",
  });
  assert.match(invoice, /invoice INV-1001 for GH₵1,020.00/);
  assert.match(invoice, /Still to pay: GH₵720.00, due 29 Dec 2026/);
  assert.ok(invoice.endsWith("https://example.test/receipt/abc"));
  const receipt = receiptShareText({ kind: "receipt", shopName: "Shop", number: "AK-1", total: "GH₵5.00", url: "u" });
  assert.doesNotMatch(receipt, /Still to pay/);
});

test("WhatsApp links only address a number that looks complete", () => {
  assert.equal(whatsAppShareHref("hi", "233244123456"), "https://wa.me/233244123456?text=hi");
  assert.equal(whatsAppShareHref("hi there", ""), "https://wa.me/?text=hi%20there");
  assert.equal(whatsAppShareHref("hi", "2332"), "https://wa.me/?text=hi");
});
