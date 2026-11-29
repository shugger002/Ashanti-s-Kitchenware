import assert from "node:assert/strict";
import test from "node:test";
import {
  checkCredit,
  CreditError,
  dueDateFrom,
  normalizeGhanaPhone,
  paymentStatusFor,
  planAllocation,
  type OpenInvoice,
} from "./wholesale-credit";

const invoices: OpenInvoice[] = [
  { orderId: "c", outstanding: 300, dueDate: null, createdAt: "2026-11-01T10:00:00Z" },
  { orderId: "b", outstanding: 200, dueDate: "2026-11-20", createdAt: "2026-11-05T10:00:00Z" },
  { orderId: "a", outstanding: 100.5, dueDate: "2026-11-10", createdAt: "2026-11-06T10:00:00Z" },
];

test("pays the oldest due invoice first, then undated ones", () => {
  const plan = planAllocation(350, invoices);
  assert.deepEqual(plan.allocations, [
    { orderId: "a", amount: 100.5 },
    { orderId: "b", amount: 200 },
    { orderId: "c", amount: 49.5 },
  ]);
  assert.equal(plan.leftover, 0);
});

test("money beyond what is owed stays as credit", () => {
  const plan = planAllocation(700, invoices);
  assert.equal(plan.allocations.reduce((sum, a) => sum + a.amount, 0), 600.5);
  assert.equal(plan.leftover, 99.5);
});

test("a payment with no open invoices is all credit", () => {
  assert.deepEqual(planAllocation(50, []), { allocations: [], leftover: 50 });
});

test("staff can choose which invoice a payment goes to", () => {
  const plan = planAllocation(250, invoices, [
    { orderId: "c", amount: 200 },
    { orderId: "a", amount: 0 },
  ]);
  assert.deepEqual(plan.allocations, [{ orderId: "c", amount: 200 }]);
  assert.equal(plan.leftover, 50);
});

test("refuses a chosen split that overpays an invoice or the payment", () => {
  assert.throws(() => planAllocation(500, invoices, [{ orderId: "a", amount: 101 }]), CreditError);
  assert.throws(
    () =>
      planAllocation(150, invoices, [
        { orderId: "a", amount: 100 },
        { orderId: "b", amount: 100 },
      ]),
    /more than the payment/,
  );
  assert.throws(() => planAllocation(50, invoices, [{ orderId: "zz", amount: 10 }]), /no longer open/);
  assert.throws(() => planAllocation(0, invoices), /above zero/);
});

test("cent-level splits do not drift", () => {
  const many: OpenInvoice[] = Array.from({ length: 3 }, (_, i) => ({
    orderId: `o${i}`,
    outstanding: 0.1,
    dueDate: null,
    createdAt: `2026-11-0${i + 1}T00:00:00Z`,
  }));
  const plan = planAllocation(0.3, many);
  assert.equal(plan.allocations.length, 3);
  assert.equal(plan.leftover, 0);
});

test("payment status follows the amount paid", () => {
  assert.equal(paymentStatusFor(100, 0), "unpaid");
  assert.equal(paymentStatusFor(100, 40), "partially_paid");
  assert.equal(paymentStatusFor(100, 100), "paid");
  assert.equal(paymentStatusFor(0.3, 0.1 + 0.2), "paid");
  assert.equal(paymentStatusFor(100, 70, 30), "paid");
  assert.equal(paymentStatusFor(100, 40, 30), "partially_paid");
});

test("credit check: within limit is fine", () => {
  const check = checkCredit({ status: "active", creditLimit: 1000, outstanding: 400, overdueCount: 0, newAmount: 600 });
  assert.equal(check.ok, true);
  assert.equal(check.available, 600);
});

test("credit check: over limit, no limit, overdue, hold and blocked", () => {
  const base = { status: "active", creditLimit: 1000, outstanding: 400, overdueCount: 0 };
  assert.deepEqual(checkCredit({ ...base, newAmount: 600.01 }).problems, ["over_limit"]);
  assert.deepEqual(checkCredit({ ...base, creditLimit: 0, newAmount: 1 }).problems, ["no_credit"]);
  assert.deepEqual(checkCredit({ ...base, overdueCount: 1, newAmount: 10 }).problems, ["overdue"]);
  assert.deepEqual(checkCredit({ ...base, status: "on_hold", newAmount: 10 }).problems, ["on_hold"]);
  assert.deepEqual(checkCredit({ ...base, status: "on_hold", newAmount: 0 }).problems, [], "on hold can still pay cash");
  assert.deepEqual(checkCredit({ ...base, status: "blocked", newAmount: 0 }).problems, ["blocked"]);
});

test("credit check: money already on account counts towards the limit", () => {
  const check = checkCredit({
    status: "active",
    creditLimit: 500,
    outstanding: 600,
    unappliedCredit: 200,
    overdueCount: 0,
    newAmount: 100,
  });
  assert.equal(check.outstanding, 400);
  assert.equal(check.ok, true);
  const covered = checkCredit({
    status: "active",
    creditLimit: 0,
    outstanding: 0,
    unappliedCredit: 200,
    overdueCount: 0,
    newAmount: 150,
  });
  assert.deepEqual(covered.problems, [], "money on account pays for a cash-only customer's sale");
});

test("due dates and phone numbers", () => {
  assert.equal(dueDateFrom(new Date("2026-11-29T23:00:00Z"), 30), "2026-12-29");
  assert.equal(dueDateFrom(new Date("2026-11-29T23:00:00Z"), 0), null);
  assert.equal(normalizeGhanaPhone("+233 24 123 4567"), "0241234567");
  assert.equal(normalizeGhanaPhone("024-123-4567"), "0241234567");
  assert.equal(normalizeGhanaPhone("241234567"), "0241234567");
  assert.equal(normalizeGhanaPhone("12345"), null);
});
