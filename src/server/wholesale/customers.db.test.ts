import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query, withTransaction } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { CreditError } from "@/lib/wholesale-credit";
import {
  applyUnappliedCredit,
  createWholesaleCustomer,
  getWholesaleCustomer,
  listWholesaleCustomers,
  lockCustomerCredit,
  recordCustomerPayment,
  reverseCustomerPayment,
  updateCreditTerms,
} from "@/server/wholesale/customers";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Wholesale tests only run against a local database.");
}

const tag = `wc-${Date.now()}`;
let staffId = "";
const customerIds: string[] = [];
let phoneSeq = 0;

function testPhone() {
  phoneSeq += 1;
  return `059${String(Date.now()).slice(-5)}${String(phoneSeq).padStart(2, "0")}`;
}

async function newCustomer(name = "Test Traders") {
  const id = await createWholesaleCustomer({ businessName: `${name} ${tag}`, contactName: "Ama", phone: testPhone() }, staffId);
  customerIds.push(id);
  return id;
}

async function invoice(customerId: string, total: number, opts: { dueDaysAgo?: number; ageMinutes?: number } = {}) {
  const orderId = randomUUID();
  await query(sql`
    INSERT INTO orders (id, public_ref, full_name, phone, delivery_method, status, payment_status,
                        subtotal, total, idempotency_key, channel, wholesale_customer_id, due_date, created_at)
    VALUES (${orderId}, ${`AK-WS-${orderId.slice(0, 8)}`}, 'Test Traders', '', 'collection', 'collected', 'unpaid',
            ${total}, ${total}, ${`${tag}-${orderId}`}, 'pos_wholesale', ${customerId},
            ${opts.dueDaysAgo == null ? null : sql`current_date - ${opts.dueDaysAgo}::int`},
            now() - make_interval(mins => ${opts.ageMinutes ?? 0}))
  `);
  return orderId;
}

async function order(orderId: string) {
  const row = (
    await query<{ amount_paid: string; payment_status: string }>(
      sql`SELECT amount_paid::text, payment_status FROM orders WHERE id = ${orderId}`,
    )
  ).rows[0];
  return { amountPaid: Number(row.amount_paid), paymentStatus: row.payment_status };
}

function pay(customerId: string, amount: number, extra: Partial<Parameters<typeof recordCustomerPayment>[0]> = {}) {
  return recordCustomerPayment(
    { customerId, amount, method: "cash", idempotencyKey: randomUUID(), ...extra },
    staffId,
  );
}

before(async () => {
  staffId = (await query<{ id: string }>(sql`SELECT id FROM users ORDER BY created_at LIMIT 1`)).rows[0].id;
});

after(async () => {
  if (customerIds.length > 0) {
    await query(sql`DELETE FROM payments WHERE wholesale_customer_id = ANY(${customerIds}::uuid[])`);
    await query(sql`DELETE FROM orders WHERE wholesale_customer_id = ANY(${customerIds}::uuid[])`);
    await query(sql`DELETE FROM admin_audit_logs WHERE entity_id = ANY(${customerIds}::text[])`);
    await query(sql`DELETE FROM wholesale_customers WHERE id = ANY(${customerIds}::uuid[])`);
  }
  await getPool().end();
});

test("adds a customer with a clean phone number and refuses a second one with the same phone", async () => {
  const phone = testPhone();
  const id = await createWholesaleCustomer(
    { businessName: `Phone Check ${tag}`, contactName: "Kofi", phone: `+233 ${phone.slice(1)}` },
    staffId,
  );
  customerIds.push(id);
  const saved = await getWholesaleCustomer(id);
  assert.equal(saved?.phone, phone);
  assert.equal(saved?.creditLimit, 0);
  await assert.rejects(
    createWholesaleCustomer({ businessName: `Other ${tag}`, contactName: "Esi", phone }, staffId),
    /already belongs to/,
  );
});

test("an instalment pays the oldest invoice first and marks part payments", async () => {
  const customerId = await newCustomer();
  const older = await invoice(customerId, 300, { ageMinutes: 60 });
  const newer = await invoice(customerId, 200);

  const first = await pay(customerId, 350);
  assert.equal(first.allocated, 350);
  assert.equal(first.leftover, 0);
  assert.deepEqual(await order(older), { amountPaid: 300, paymentStatus: "paid" });
  assert.deepEqual(await order(newer), { amountPaid: 50, paymentStatus: "partially_paid" });

  await pay(customerId, 150, { method: "momo", reference: "MOMO-123" });
  assert.deepEqual(await order(newer), { amountPaid: 200, paymentStatus: "paid" });
  const detail = await getWholesaleCustomer(customerId);
  assert.equal(detail?.owed, 0);
  assert.equal(detail?.payments.length, 2);
});

test("mobile money, bank and cheque payments need a reference", async () => {
  const customerId = await newCustomer();
  await assert.rejects(pay(customerId, 10, { method: "momo" }), CreditError);
  await assert.rejects(pay(customerId, 10, { method: "bitcoin" }), /how they paid/);
});

test("an overpayment stays on the account and pays the next invoice", async () => {
  const customerId = await newCustomer();
  const first = await invoice(customerId, 100);
  const result = await pay(customerId, 160);
  assert.equal(result.leftover, 60);
  assert.equal((await getWholesaleCustomer(customerId))?.unappliedCredit, 60);

  const next = await invoice(customerId, 80);
  await withTransaction(async (db) => {
    await db.query(sql`SELECT id FROM wholesale_customers WHERE id = ${customerId} FOR UPDATE`);
    await applyUnappliedCredit(db, customerId);
  });
  assert.deepEqual(await order(first), { amountPaid: 100, paymentStatus: "paid" });
  assert.deepEqual(await order(next), { amountPaid: 60, paymentStatus: "partially_paid" });
  const detail = await getWholesaleCustomer(customerId);
  assert.equal(detail?.unappliedCredit, 0);
  assert.equal(detail?.owed, 20);
});

test("the same payment form sent twice is recorded once", async () => {
  const customerId = await newCustomer();
  await invoice(customerId, 100);
  const key = randomUUID();
  const one = await pay(customerId, 40, { idempotencyKey: key });
  const two = await pay(customerId, 40, { idempotencyKey: key });
  assert.equal(two.duplicate, true);
  assert.equal(two.paymentId, one.paymentId);
  const count = await query<{ n: string }>(sql`SELECT COUNT(*)::text AS n FROM payments WHERE wholesale_customer_id = ${customerId}`);
  assert.equal(count.rows[0].n, "1");
  await assert.rejects(pay(customerId, 99, { idempotencyKey: key }), /Reload/);
});

test("staff can put a payment against a chosen invoice", async () => {
  const customerId = await newCustomer();
  const older = await invoice(customerId, 100, { ageMinutes: 60 });
  const newer = await invoice(customerId, 100);
  await pay(customerId, 70, { allocations: [{ orderId: newer, amount: 70 }] });
  assert.deepEqual(await order(older), { amountPaid: 0, paymentStatus: "unpaid" });
  assert.deepEqual(await order(newer), { amountPaid: 70, paymentStatus: "partially_paid" });
  await assert.rejects(pay(customerId, 50, { allocations: [{ orderId: newer, amount: 31 }] }), /more than that invoice/);
});

test("reversing a payment puts the debt back and cannot happen twice", async () => {
  const customerId = await newCustomer();
  const bill = await invoice(customerId, 100);
  const cheque = await pay(customerId, 100, { method: "cheque", reference: "CHQ-1" });
  assert.equal((await order(bill)).paymentStatus, "paid");

  await reverseCustomerPayment({ paymentId: cheque.paymentId, reason: "Cheque bounced" }, staffId);
  assert.deepEqual(await order(bill), { amountPaid: 0, paymentStatus: "unpaid" });
  const detail = await getWholesaleCustomer(customerId);
  assert.equal(detail?.owed, 100);
  assert.equal(detail?.payments[0].status, "reversed");
  await assert.rejects(
    reverseCustomerPayment({ paymentId: cheque.paymentId, reason: "Again" }, staffId),
    /already reversed/,
  );
});

test("credit check uses the limit, money owed and overdue invoices", async () => {
  const customerId = await newCustomer();
  await updateCreditTerms(customerId, { creditLimit: 1000, paymentTermsDays: 30, status: "active", reason: "Good payer" }, staffId);
  await invoice(customerId, 400);

  const fits = await withTransaction((db) => lockCustomerCredit(db, customerId, 600));
  assert.equal(fits.ok, true);
  assert.equal(fits.available, 600);
  const over = await withTransaction((db) => lockCustomerCredit(db, customerId, 601));
  assert.deepEqual(over.problems, ["over_limit"]);

  await invoice(customerId, 50, { dueDaysAgo: 2 });
  const late = await withTransaction((db) => lockCustomerCredit(db, customerId, 10));
  assert.ok(late.problems.includes("overdue"));
  const listed = await listWholesaleCustomers({ filter: "overdue", q: tag });
  assert.ok(listed.some((c) => c.id === customerId));

  await updateCreditTerms(customerId, { creditLimit: 1000, paymentTermsDays: 30, status: "blocked", reason: "Stopped paying" }, staffId);
  const blocked = await withTransaction((db) => lockCustomerCredit(db, customerId, 0));
  assert.deepEqual(blocked.problems, ["blocked"]);
  await assert.rejects(
    updateCreditTerms(customerId, { creditLimit: -1, paymentTermsDays: 30, status: "active", reason: "x" }, staffId),
    CreditError,
  );
});

test("two payments at the same moment never overpay an invoice", async () => {
  const customerId = await newCustomer();
  const bill = await invoice(customerId, 100);
  const results = await Promise.all([pay(customerId, 70), pay(customerId, 70)]);
  assert.equal(results.reduce((sum, r) => sum + r.allocated, 0), 100);
  assert.deepEqual(await order(bill), { amountPaid: 100, paymentStatus: "paid" });
  assert.equal((await getWholesaleCustomer(customerId))?.unappliedCredit, 40);
});
