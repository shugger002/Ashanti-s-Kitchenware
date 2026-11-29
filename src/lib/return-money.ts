export class ReturnMoneyError extends Error {}

const MONEY_METHODS = ["cash", "momo", "card", "bank_transfer"] as const;

function cents(value: number) {
  return Math.round(value * 100);
}

export type ReturnSettlement = {
  /** Cash, mobile money, card or bank, given back now. */
  cashRefund: number;
  /** Part of this return that clears what they still owe on the invoice. */
  balanceCredit: number;
  /** Extra value put on a wholesale account, to use on a later invoice. */
  looseCredit: number;
  /** balanceCredit plus looseCredit. */
  credit: number;
};

/**
 * Goods come off the bill first. Money already received, beyond what is still owed
 * after this return, is given back. A later return only gives back what is still held.
 */
export function settleReturn(input: {
  total: number;
  amountPaid: number;
  returnedValue: number;
  goodsValue: number;
  refundMethod: string;
}): ReturnSettlement {
  const total = cents(input.total);
  const paid = cents(input.amountPaid);
  const returned = cents(input.returnedValue);
  const goods = cents(input.goodsValue);
  if (goods <= 0) throw new ReturnMoneyError("Say what is coming back.");
  const owed = Math.max(0, total - returned - paid);
  const balanceCredit = Math.min(goods, owed);
  const rest = goods - balanceCredit;
  const moneyBack = (MONEY_METHODS as readonly string[]).includes(input.refundMethod);
  let cashRefund = 0;
  let looseCredit = 0;
  if (moneyBack) cashRefund = rest;
  else if (input.refundMethod === "store_credit") looseCredit = rest;
  else if (rest > 0) {
    throw new ReturnMoneyError(
      owed === 0
        ? "Choose how to give the money back."
        : "This return is worth more than they still owe. Choose how to give the rest back.",
    );
  }
  return {
    cashRefund: cashRefund / 100,
    balanceCredit: balanceCredit / 100,
    looseCredit: looseCredit / 100,
    credit: (balanceCredit + looseCredit) / 100,
  };
}
