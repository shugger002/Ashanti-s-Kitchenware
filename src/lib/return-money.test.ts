import assert from "node:assert/strict";
import test from "node:test";
import { ReturnMoneyError, settleReturn } from "./return-money";

test("a paid sale gives cash back and a later return does not give it twice", () => {
  const first = settleReturn({ total: 100, amountPaid: 100, returnedValue: 0, goodsValue: 30, refundMethod: "cash" });
  assert.deepEqual(first, { cashRefund: 30, balanceCredit: 0, looseCredit: 0, credit: 0 });
  const second = settleReturn({
    total: 100,
    amountPaid: 70,
    returnedValue: 30,
    goodsValue: 70,
    refundMethod: "cash",
  });
  assert.equal(second.cashRefund, 70);
  assert.equal(first.cashRefund + second.cashRefund, 100);
});

test("what they still owe comes off before any money goes back", () => {
  const part = settleReturn({ total: 100, amountPaid: 40, returnedValue: 0, goodsValue: 30, refundMethod: "cash" });
  assert.deepEqual(part, { cashRefund: 0, balanceCredit: 30, looseCredit: 0, credit: 30 });
  const rest = settleReturn({ total: 100, amountPaid: 40, returnedValue: 30, goodsValue: 70, refundMethod: "momo" });
  assert.equal(rest.balanceCredit, 30);
  assert.equal(rest.cashRefund, 40);
});

test("store credit keeps the extra on the account, and none refuses to swallow money", () => {
  const credit = settleReturn({
    total: 100,
    amountPaid: 100,
    returnedValue: 0,
    goodsValue: 25,
    refundMethod: "store_credit",
  });
  assert.equal(credit.looseCredit, 25);
  assert.equal(credit.cashRefund, 0);
  assert.throws(
    () => settleReturn({ total: 100, amountPaid: 100, returnedValue: 0, goodsValue: 25, refundMethod: "none" }),
    ReturnMoneyError,
  );
});

test("a return inside the balance needs no money back", () => {
  const settled = settleReturn({ total: 110, amountPaid: 0, returnedValue: 0, goodsValue: 100, refundMethod: "none" });
  assert.equal(settled.cashRefund, 0);
  assert.equal(settled.balanceCredit, 100);
});
