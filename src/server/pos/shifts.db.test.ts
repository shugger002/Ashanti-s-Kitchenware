import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { getPool, query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";
import { adjustmentFingerprint } from "@/lib/till";
import { createAdminUser } from "@/server/auth/login";
import { ApprovalError, grantApproval } from "@/server/pos/approvals";
import { createTillSale, TillError, type TillSaleInput } from "@/server/pos/sale";
import { closeShift, getShiftSummary, listShiftSales, openShift, recordCashMovement } from "@/server/pos/shifts";
import { voidTillSale } from "@/server/pos/void";

const databaseUrl = process.env.DATABASE_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(databaseUrl ? new URL(databaseUrl).hostname : "")) {
  throw new Error("Shift tests only run against a local database.");
}

const tag = `shift-${Date.now()}`;
const managerEmail = `${tag}-manager@example.test`;
const managerPassword = randomBytes(12).toString("base64url");
const cashier2Email = `${tag}-cashier2@example.test`;
const cashier2Password = randomBytes(12).toString("base64url");
let managerId = "";
let cashierId = "";
let cashier2Id = "";
let productId = "";
let shiftId = "";

async function onHand() {
  return (await query<{ on_hand: number }>(sql`SELECT on_hand FROM inventory WHERE product_id = ${productId}`)).rows[0].on_hand;
}

function sell(input: Partial<TillSaleInput> & Pick<TillSaleInput, "expectedTotal">, by = cashierId, canApprove = false) {
  return createTillSale(
    {
      lines: [{ productId, variantId: null, quantity: 1 }],
      method: "cash",
      amountTendered: 1000,
      idempotencyKey: randomUUID(),
      ...input,
    },
    by,
    { canApprove },
  );
}

function approve(kind: "discount" | "price_override" | "void" | "cash_out", metadata: Record<string, unknown>, password = managerPassword) {
  return grantApproval({
    kind,
    reason: "Customer asked",
    requestedBy: cashierId,
    email: managerEmail,
    password,
    ip: null,
    metadata,
  });
}

async function expected() {
  return (await getShiftSummary(shiftId))!.expectedCash;
}

before(async () => {
  managerId = await createAdminUser({ email: managerEmail, password: managerPassword, fullName: "Ama Manager", roles: ["store_admin"] });
  cashierId = await createAdminUser({
    email: `${tag}-cashier@example.test`,
    password: randomBytes(12).toString("base64url"),
    fullName: "Kofi Cashier",
    roles: ["cashier"],
  });
  cashier2Id = await createAdminUser({ email: cashier2Email, password: cashier2Password, fullName: "Yaa Cashier", roles: ["cashier"] });
  productId = (
    await query<{ id: string }>(sql`
      INSERT INTO products (name, slug, sku, price, is_active, cost_price)
      VALUES ('Shift test blender', ${tag}, ${tag}, 100, TRUE, 60) RETURNING id
    `)
  ).rows[0].id;
  await query(sql`INSERT INTO inventory (product_id, on_hand) VALUES (${productId}, 50)`);
});

after(async () => {
  const users = [managerId, cashierId, cashier2Id].filter(Boolean);
  const orders = (
    await query<{ id: string }>(sql`SELECT DISTINCT order_id AS id FROM order_items WHERE product_id = ${productId}`)
  ).rows.map((row) => row.id);
  const shifts = (await query<{ id: string }>(sql`SELECT id FROM shifts WHERE cashier_user_id = ANY(${users}::uuid[])`)).rows.map(
    (row) => row.id,
  );
  await query(sql`DELETE FROM payments WHERE order_id = ANY(${orders}::uuid[])`);
  await query(sql`DELETE FROM orders WHERE id = ANY(${orders}::uuid[])`);
  await query(sql`DELETE FROM cash_movements WHERE shift_id = ANY(${shifts}::uuid[])`);
  await query(sql`DELETE FROM approvals WHERE requested_by = ANY(${users}::uuid[]) OR approved_by = ANY(${users}::uuid[])`);
  await query(sql`DELETE FROM shifts WHERE id = ANY(${shifts}::uuid[])`);
  await query(sql`DELETE FROM admin_audit_logs WHERE actor_user_id = ANY(${users}::uuid[])`);
  await query(sql`DELETE FROM login_attempts WHERE identifier LIKE ${`${tag}%`}`);
  await query(sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`);
  await query(sql`DELETE FROM products WHERE id = ${productId}`);
  await getPool().end();
});

test("nothing can be sold until the till is opened", async () => {
  await assert.rejects(sell({ expectedTotal: 100 }), (error: Error) => error instanceof TillError && /Open the till/.test(error.message));
  assert.equal(await onHand(), 50);
});

test("the drawer total follows cash sales, drops and pay-ins but not mobile money", async () => {
  shiftId = (await openShift(cashierId, 100)).id;
  assert.equal((await openShift(cashierId, 999)).id, shiftId, "opening twice keeps the same shift");
  await sell({ lines: [{ productId, variantId: null, quantity: 2 }], expectedTotal: 200, amountTendered: 250 });
  await sell({ expectedTotal: 100, method: "momo", reference: "MP-1234567" });
  await recordCashMovement({ shiftId, kind: "drop", amount: 50, reason: "Safe", actorUserId: cashierId, canApprove: false });
  await recordCashMovement({ shiftId, kind: "pay_in", amount: 20, reason: "More change", actorUserId: cashierId, canApprove: false });
  const summary = (await getShiftSummary(shiftId))!;
  assert.equal(summary.expectedCash, 270);
  assert.equal(summary.salesCount, 2);
  assert.deepEqual(
    summary.takings.map((row) => [row.method, row.amount]).sort(),
    [
      ["cash", 200],
      ["momo", 100],
    ],
  );
  await assert.rejects(
    recordCashMovement({ shiftId, kind: "drop", amount: 5000, reason: "Too much", actorUserId: cashierId, canApprove: false }),
    /only be 270.00 in the drawer/,
  );
});

test("a cashier's pay-out needs a manager, for exactly the approved amount, once", async () => {
  await assert.rejects(
    recordCashMovement({ shiftId, kind: "pay_out", amount: 30, reason: "Transport", actorUserId: cashierId, canApprove: false }),
    ApprovalError,
  );
  await assert.rejects(approve("cash_out", { amount: 30 }, "wrong-password"), /did not match a manager/);
  const failures = (await query<{ n: number }>(sql`SELECT failed_login_count AS n FROM users WHERE id = ${managerId}`)).rows[0].n;
  assert.equal(failures, 1, "a wrong password counts towards the manager's lockout");

  await assert.rejects(
    grantApproval({ kind: "cash_out", reason: "Self", requestedBy: managerId, email: managerEmail, password: managerPassword, ip: null, metadata: {} }),
    /Someone else has to approve/,
  );
  await assert.rejects(
    grantApproval({ kind: "cash_out", reason: "Peer", requestedBy: cashierId, email: cashier2Email, password: cashier2Password, ip: null, metadata: {} }),
    /Only an owner or manager/,
  );

  const grant = await approve("cash_out", { amount: 30 });
  assert.equal(grant.approverName, "Ama");
  await assert.rejects(
    recordCashMovement({ shiftId, kind: "pay_out", amount: 25, reason: "Transport", actorUserId: cashierId, canApprove: false, approvalId: grant.approvalId }),
    /not what the manager approved/,
  );
  await recordCashMovement({ shiftId, kind: "pay_out", amount: 30, reason: "Transport", actorUserId: cashierId, canApprove: false, approvalId: grant.approvalId });
  await assert.rejects(
    recordCashMovement({ shiftId, kind: "pay_out", amount: 30, reason: "Again", actorUserId: cashierId, canApprove: false, approvalId: grant.approvalId }),
    /already used/,
  );
  assert.equal(await expected(), 240);
});

test("a discount needs a reason and a manager's approval for that exact discount", async () => {
  await assert.rejects(sell({ expectedTotal: 90, discount: 10, adjustReason: "Loyal customer" }), /manager has to approve/);
  await assert.rejects(sell({ expectedTotal: 90, discount: 10 }), /Say why/);
  const grant = await approve("discount", { fingerprint: adjustmentFingerprint([], 10) });
  await assert.rejects(
    sell({ expectedTotal: 80, discount: 20, adjustReason: "Loyal customer", approvalId: grant.approvalId }),
    /not what the manager approved/,
  );
  const sale = await sell({ expectedTotal: 90, discount: 10, adjustReason: "Loyal customer", approvalId: grant.approvalId, amountTendered: 100 });
  const order = (
    await query<{ subtotal: string; discount_amount: string; total: string }>(sql`
      SELECT subtotal::text, discount_amount::text, total::text FROM orders WHERE id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(order, { subtotal: "100.00", discount_amount: "10.00", total: "90.00" });
  const used = (await query<{ entity_id: string }>(sql`SELECT entity_id FROM approvals WHERE id = ${grant.approvalId}`)).rows[0];
  assert.equal(used.entity_id, sale.orderId);
  assert.equal(await expected(), 330);
});

test("a changed price is saved as an override linked to the approval", async () => {
  const change = { productId, variantId: null, unitPrice: 70 };
  const grant = await approve("price_override", { fingerprint: adjustmentFingerprint([change], 0) });
  const sale = await sell({ expectedTotal: 70, priceChanges: [change], adjustReason: "Dented box", approvalId: grant.approvalId });
  const item = (
    await query<{ unit_price: string; retail_unit_price: string; pricing_source: string; approval_id: string }>(sql`
      SELECT unit_price::text, retail_unit_price::text, pricing_source, approval_id FROM order_items WHERE order_id = ${sale.orderId}
    `)
  ).rows[0];
  assert.deepEqual(item, { unit_price: "70.00", retail_unit_price: "100.00", pricing_source: "override", approval_id: grant.approvalId });
  assert.equal(await expected(), 400);
});

test("a manager gives their own discount without asking anyone", async () => {
  const managerShift = (await openShift(managerId, 0)).id;
  const sale = await sell({ expectedTotal: 95, discount: 5, adjustReason: "Regular" }, managerId, true);
  assert.equal(sale.total, 95);
  await closeShift({ shiftId: managerShift, countedCash: 95, actorUserId: managerId, canManage: true });
});

test("voiding a sale puts the stock back and takes the cash off the drawer total", async () => {
  const sale = await sell({ expectedTotal: 100 });
  assert.equal(await expected(), 500);
  const before = await onHand();
  await assert.rejects(voidTillSale({ orderId: sale.orderId, reason: "Wrong item", actorUserId: cashierId, canApprove: false }), ApprovalError);
  await assert.rejects(
    voidTillSale({ orderId: sale.orderId, reason: "Wrong item", actorUserId: cashier2Id, canApprove: false }),
    /someone else's till/,
  );
  const grant = await approve("void", { orderId: sale.orderId });
  await voidTillSale({ orderId: sale.orderId, reason: "Wrong item", actorUserId: cashierId, canApprove: false, approvalId: grant.approvalId });
  assert.equal(await onHand(), before + 1);
  const order = (await query<{ status: string; payment_status: string }>(sql`SELECT status, payment_status FROM orders WHERE id = ${sale.orderId}`)).rows[0];
  assert.deepEqual(order, { status: "cancelled", payment_status: "refunded" });
  const payment = (await query<{ status: string }>(sql`SELECT status FROM payments WHERE order_id = ${sale.orderId}`)).rows[0];
  assert.equal(payment.status, "reversed");
  assert.equal(await expected(), 400);
  await assert.rejects(
    voidTillSale({ orderId: sale.orderId, reason: "Again", actorUserId: managerId, canApprove: true }),
    /already voided/,
  );
  const summary = (await getShiftSummary(shiftId))!;
  assert.equal(summary.voidCount, 1);
});

test("closing the till keeps the count and the difference, and needs a note when it is off", async () => {
  const lastSale = await sell({ expectedTotal: 100, method: "card", reference: "APPR-55" });
  await assert.rejects(
    closeShift({ shiftId, countedCash: 395, actorUserId: cashier2Id, canManage: false }),
    /someone else's till/,
  );
  await assert.rejects(closeShift({ shiftId, countedCash: 395, actorUserId: cashierId, canManage: false }), /add a note/);
  const result = await closeShift({ shiftId, countedCash: 395, notes: "A 5 cedi note is missing", actorUserId: cashierId, canManage: false });
  assert.deepEqual(result, { expectedCash: 400, countedCash: 395, variance: -5 });
  await assert.rejects(closeShift({ shiftId, countedCash: 400, actorUserId: cashierId, canManage: false }), /already closed/);

  const summary = (await getShiftSummary(shiftId))!;
  assert.equal(summary.status, "closed");
  assert.equal(summary.variance, -5);
  assert.ok((await listShiftSales(shiftId)).every((sale) => !sale.voidable));
  await assert.rejects(
    voidTillSale({ orderId: lastSale.orderId, reason: "Late", actorUserId: managerId, canApprove: true }),
    /shift is closed/,
  );
  await assert.rejects(sell({ expectedTotal: 100 }), /Open the till/);
});
