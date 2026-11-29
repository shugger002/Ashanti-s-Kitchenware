import { parseMoney } from "@/lib/money";
import { isUuid } from "@/lib/utils";
import {
  amountOutstanding,
  checkCredit,
  CreditError,
  CUSTOMER_STATUSES,
  normalizeGhanaPhone,
  PAYMENT_METHODS,
  paymentStatusFor,
  planAllocation,
  sortForPayment,
  type Allocation,
  type CreditCheck,
  type OpenInvoice,
  type PaymentMethod,
} from "@/lib/wholesale-credit";
import { query, withTransaction, type Db } from "@/server/db/pool";
import { likeContains, sql, sqlAnd, type SqlQuery } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";

/** Orders that still count against a customer: not cancelled or refunded, and not fully paid. */
const OPEN_INVOICE = sql`o.status NOT IN ('cancelled', 'refunded') AND (o.amount_paid + o.returned_value) < o.total`;

const BALANCE_JOINS = sql`
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(GREATEST(0, o.total - o.returned_value - o.amount_paid)), 0) AS owed,
           COUNT(*) FILTER (WHERE o.due_date < current_date) AS overdue_count,
           COALESCE(SUM(GREATEST(0, o.total - o.returned_value - o.amount_paid)) FILTER (WHERE o.due_date < current_date), 0) AS overdue_amount
      FROM orders o
     WHERE o.wholesale_customer_id = c.id AND ${OPEN_INVOICE}
  ) bal ON TRUE
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(p.amount), 0)
         - COALESCE((SELECT SUM(pa.amount) FROM payment_allocations pa
                      JOIN payments pp ON pp.id = pa.payment_id
                     WHERE pp.wholesale_customer_id = c.id AND pp.status = 'successful'), 0) AS unapplied
      FROM payments p
     WHERE p.wholesale_customer_id = c.id AND p.status = 'successful'
  ) cred ON TRUE
`;

type BalanceRow = {
  owed: string;
  overdue_count: string;
  overdue_amount: string;
  unapplied: string;
};

export type CustomerBalance = {
  owed: number;
  overdueCount: number;
  overdueAmount: number;
  unappliedCredit: number;
};

function toBalance(row: BalanceRow): CustomerBalance {
  return {
    owed: parseMoney(row.owed),
    overdueCount: Number(row.overdue_count),
    overdueAmount: parseMoney(row.overdue_amount),
    unappliedCredit: parseMoney(row.unapplied),
  };
}

export type WholesaleCustomerSummary = CustomerBalance & {
  id: string;
  businessName: string;
  contactName: string;
  phone: string;
  status: string;
  creditLimit: number;
  creditLeft: number;
  paymentTermsDays: number;
};

type SummaryRow = BalanceRow & {
  id: string;
  business_name: string;
  contact_name: string;
  phone: string;
  status: string;
  credit_limit: string;
  payment_terms_days: number;
};

function toSummary(row: SummaryRow): WholesaleCustomerSummary {
  const balance = toBalance(row);
  const credit = checkCredit({
    status: row.status,
    creditLimit: parseMoney(row.credit_limit),
    outstanding: balance.owed,
    unappliedCredit: balance.unappliedCredit,
    overdueCount: balance.overdueCount,
    newAmount: 0,
  });
  return {
    ...balance,
    id: row.id,
    businessName: row.business_name,
    contactName: row.contact_name,
    phone: row.phone,
    status: row.status,
    creditLimit: credit.creditLimit,
    creditLeft: credit.available,
    paymentTermsDays: row.payment_terms_days,
  };
}

export type CustomerFilter = "owes" | "overdue" | "hold" | "all";

export async function listWholesaleCustomers(opts: { q?: string; filter?: CustomerFilter } = {}) {
  const where: SqlQuery[] = [];
  const q = opts.q?.trim();
  if (q) {
    const like = likeContains(q);
    const digits = q.replace(/\D/g, "");
    where.push(sql`(c.business_name ILIKE ${like} OR c.contact_name ILIKE ${like}
      ${digits.length >= 3 ? sql`OR c.phone LIKE ${likeContains(digits.replace(/^233/, ""))}` : sql``})`);
  }
  if (opts.filter === "owes") where.push(sql`bal.owed > 0`);
  if (opts.filter === "overdue") where.push(sql`bal.overdue_count > 0`);
  if (opts.filter === "hold") where.push(sql`c.status <> 'active'`);
  const result = await query<SummaryRow>(sql`
    SELECT c.id, c.business_name, c.contact_name, c.phone, c.status, c.credit_limit::text, c.payment_terms_days,
           bal.owed::text, bal.overdue_count::text, bal.overdue_amount::text, cred.unapplied::text
      FROM wholesale_customers c
      ${BALANCE_JOINS}
     WHERE ${sqlAnd(where)}
     ORDER BY bal.overdue_count DESC, bal.owed DESC, lower(c.business_name)
     LIMIT 300
  `);
  return result.rows.map(toSummary);
}

export async function getWholesaleGlance() {
  const result = await query<{ customers: string; owed: string; overdue: string; held: string }>(sql`
    SELECT COUNT(*)::text AS customers,
           COALESCE(SUM(bal.owed), 0)::text AS owed,
           COUNT(*) FILTER (WHERE bal.overdue_count > 0)::text AS overdue,
           COUNT(*) FILTER (WHERE c.status <> 'active')::text AS held
      FROM wholesale_customers c
      ${BALANCE_JOINS}
  `);
  const row = result.rows[0];
  return {
    customers: Number(row?.customers ?? 0),
    owed: parseMoney(row?.owed ?? 0),
    overdue: Number(row?.overdue ?? 0),
    held: Number(row?.held ?? 0),
  };
}

export type WholesaleCustomerDetail = WholesaleCustomerSummary & {
  email: string | null;
  taxId: string | null;
  addressLine1: string | null;
  city: string | null;
  region: string | null;
  notes: string | null;
  createdAt: string;
  invoices: {
    orderId: string;
    ref: string;
    invoiceNumber: string | null;
    total: number;
    amountPaid: number;
    outstanding: number;
    dueDate: string | null;
    overdue: boolean;
    createdAt: string;
    status: string;
    paymentStatus: string;
  }[];
  payments: {
    id: string;
    amount: number;
    method: string | null;
    reference: string | null;
    note: string | null;
    status: string;
    createdAt: string;
    recordedBy: string | null;
    allocations: { orderId: string; ref: string; amount: number }[];
    unapplied: number;
  }[];
};

export async function getWholesaleCustomer(id: string): Promise<WholesaleCustomerDetail | null> {
  if (!isUuid(id)) return null;
  const base = await query<
    SummaryRow & {
      email: string | null;
      tax_id: string | null;
      address_line1: string | null;
      city: string | null;
      region: string | null;
      notes: string | null;
      created_at: string;
    }
  >(sql`
    SELECT c.id, c.business_name, c.contact_name, c.phone, c.status, c.credit_limit::text, c.payment_terms_days,
           c.email, c.tax_id, c.address_line1, c.city, c.region, c.notes, c.created_at::text,
           bal.owed::text, bal.overdue_count::text, bal.overdue_amount::text, cred.unapplied::text
      FROM wholesale_customers c
      ${BALANCE_JOINS}
     WHERE c.id = ${id}
  `);
  const row = base.rows[0];
  if (!row) return null;

  const [invoices, payments, allocations] = await Promise.all([
    query<{
      id: string;
      public_ref: string;
      invoice_number: string | null;
      total: string;
      amount_paid: string;
      returned_value: string;
      due_date: string | null;
      overdue: boolean;
      created_at: string;
      status: string;
      payment_status: string;
    }>(sql`
      SELECT o.id, o.public_ref, o.invoice_number, o.total::text, o.amount_paid::text, o.returned_value::text,
             o.due_date::text,
             COALESCE(o.due_date < current_date, FALSE) AS overdue, o.created_at::text, o.status, o.payment_status
        FROM orders o
       WHERE o.wholesale_customer_id = ${id}
       ORDER BY (${OPEN_INVOICE}) DESC, o.created_at DESC
       LIMIT 200
    `),
    query<{
      id: string;
      amount: string;
      method: string | null;
      provider_ref: string | null;
      note: string | null;
      status: string;
      created_at: string;
      recorded_by: string | null;
    }>(sql`
      SELECT p.id, p.amount::text, p.method, p.provider_ref, p.note, p.status, p.created_at::text,
             u.full_name AS recorded_by
        FROM payments p
        LEFT JOIN users u ON u.id = p.recorded_by
       WHERE p.wholesale_customer_id = ${id}
       ORDER BY p.created_at DESC
       LIMIT 200
    `),
    query<{ payment_id: string; order_id: string; public_ref: string; invoice_number: string | null; amount: string }>(sql`
      SELECT pa.payment_id, pa.order_id, o.public_ref, o.invoice_number, pa.amount::text
        FROM payment_allocations pa
        JOIN payments p ON p.id = pa.payment_id
        JOIN orders o ON o.id = pa.order_id
       WHERE p.wholesale_customer_id = ${id}
       ORDER BY pa.created_at
    `),
  ]);

  return {
    ...toSummary(row),
    email: row.email,
    taxId: row.tax_id,
    addressLine1: row.address_line1,
    city: row.city,
    region: row.region,
    notes: row.notes,
    createdAt: row.created_at,
    invoices: invoices.rows.map((invoice) => {
      const total = parseMoney(invoice.total);
      const amountPaid = parseMoney(invoice.amount_paid);
      const returnedValue = parseMoney(invoice.returned_value);
      const closed = invoice.status === "cancelled" || invoice.status === "refunded";
      const outstanding = closed ? 0 : amountOutstanding(total, amountPaid, returnedValue);
      return {
        orderId: invoice.id,
        ref: invoice.public_ref,
        invoiceNumber: invoice.invoice_number,
        total,
        amountPaid,
        outstanding,
        dueDate: invoice.due_date,
        overdue: !closed && invoice.overdue && outstanding > 0,
        createdAt: invoice.created_at,
        status: invoice.status,
        paymentStatus: invoice.payment_status,
      };
    }),
    payments: payments.rows.map((payment) => {
      const mine = allocations.rows.filter((a) => a.payment_id === payment.id);
      const amount = parseMoney(payment.amount);
      const allocated = mine.reduce((sum, a) => sum + parseMoney(a.amount), 0);
      return {
        id: payment.id,
        amount,
        method: payment.method,
        reference: payment.provider_ref,
        note: payment.note,
        status: payment.status,
        createdAt: payment.created_at,
        recordedBy: payment.recorded_by,
        allocations: mine.map((a) => ({
          orderId: a.order_id,
          ref: a.invoice_number ?? a.public_ref,
          amount: parseMoney(a.amount),
        })),
        unapplied: payment.status === "successful" ? parseMoney(amount - allocated) : 0,
      };
    }),
  };
}

/** Balance and credit check inside a transaction. Locks the customer row so two sales cannot both use the last credit. */
export async function lockCustomerCredit(
  db: Db,
  customerId: string,
  newAmount: number,
): Promise<CreditCheck & { customer: { id: string; businessName: string; status: string; paymentTermsDays: number } }> {
  const locked = await db.query<{ id: string; business_name: string; status: string; payment_terms_days: number }>(sql`
    SELECT id, business_name, status, payment_terms_days FROM wholesale_customers WHERE id = ${customerId} FOR UPDATE
  `);
  if (!locked.rows[0]) throw new CreditError("Wholesale customer not found.");
  const result = await db.query<SummaryRow>(sql`
    SELECT c.id, c.business_name, c.contact_name, c.phone, c.status, c.credit_limit::text, c.payment_terms_days,
           bal.owed::text, bal.overdue_count::text, bal.overdue_amount::text, cred.unapplied::text
      FROM wholesale_customers c
      ${BALANCE_JOINS}
     WHERE c.id = ${customerId}
  `);
  const row = result.rows[0]!;
  const balance = toBalance(row);
  const check = checkCredit({
    status: row.status,
    creditLimit: parseMoney(row.credit_limit),
    outstanding: balance.owed,
    unappliedCredit: balance.unappliedCredit,
    overdueCount: balance.overdueCount,
    newAmount,
  });
  const customer = locked.rows[0];
  return {
    ...check,
    customer: {
      id: customer.id,
      businessName: customer.business_name,
      status: customer.status,
      paymentTermsDays: customer.payment_terms_days,
    },
  };
}

export type CustomerInput = {
  businessName: string;
  contactName: string;
  phone: string;
  email?: string | null;
  taxId?: string | null;
  addressLine1?: string | null;
  city?: string | null;
  region?: string | null;
  notes?: string | null;
};

function blankToNull(value: string | null | undefined, max: number, label: string) {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length > max) throw new CreditError(`Keep ${label} under ${max} letters.`);
  return trimmed;
}

function cleanCustomer(input: CustomerInput) {
  const businessName = input.businessName.trim();
  if (businessName.length < 2 || businessName.length > 160) {
    throw new CreditError("Enter the business name (2 to 160 letters).");
  }
  const contactName = input.contactName.trim();
  if (contactName.length < 2 || contactName.length > 120) throw new CreditError("Enter the contact person's name.");
  const phone = normalizeGhanaPhone(input.phone);
  if (!phone) throw new CreditError("Enter a Ghana phone number, like 024 123 4567.");
  const email = blankToNull(input.email, 200, "the email");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CreditError("That email does not look right.");
  return {
    businessName,
    contactName,
    phone,
    email: email?.toLowerCase() ?? null,
    taxId: blankToNull(input.taxId, 40, "the tax number"),
    addressLine1: blankToNull(input.addressLine1, 200, "the address"),
    city: blankToNull(input.city, 80, "the town"),
    region: blankToNull(input.region, 80, "the region"),
    notes: blankToNull(input.notes, 1000, "the notes"),
  };
}

async function assertPhoneFree(db: Db, phone: string, exceptId: string | null) {
  const clash = await db.query<{ business_name: string }>(sql`
    SELECT business_name FROM wholesale_customers
     WHERE phone = ${phone} AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)
     LIMIT 1
  `);
  if (clash.rows[0]) {
    throw new CreditError(`That phone number already belongs to ${clash.rows[0].business_name}.`);
  }
}

export async function createWholesaleCustomer(input: CustomerInput, actorUserId: string): Promise<string> {
  const clean = cleanCustomer(input);
  return withTransaction(async (db) => {
    await db.query(sql`SELECT pg_advisory_xact_lock(hashtext('wholesale_customer_phone'))`);
    await assertPhoneFree(db, clean.phone, null);
    const inserted = await db.query<{ id: string }>(sql`
      INSERT INTO wholesale_customers
        (business_name, contact_name, phone, email, tax_id, address_line1, city, region, notes, created_by)
      VALUES (${clean.businessName}, ${clean.contactName}, ${clean.phone}, ${clean.email}, ${clean.taxId},
              ${clean.addressLine1}, ${clean.city}, ${clean.region}, ${clean.notes}, ${actorUserId})
      RETURNING id
    `);
    const id = inserted.rows[0]!.id;
    await writeAuditLog(
      { actorUserId, action: "wholesale.customer_create", entityType: "wholesale_customer", entityId: id },
      db,
    );
    return id;
  });
}

export async function updateWholesaleCustomer(id: string, input: CustomerInput, actorUserId: string): Promise<void> {
  if (!isUuid(id)) throw new CreditError("Wholesale customer not found.");
  const clean = cleanCustomer(input);
  await withTransaction(async (db) => {
    await db.query(sql`SELECT pg_advisory_xact_lock(hashtext('wholesale_customer_phone'))`);
    await assertPhoneFree(db, clean.phone, id);
    const updated = await db.query(sql`
      UPDATE wholesale_customers
         SET business_name = ${clean.businessName}, contact_name = ${clean.contactName}, phone = ${clean.phone},
             email = ${clean.email}, tax_id = ${clean.taxId}, address_line1 = ${clean.addressLine1},
             city = ${clean.city}, region = ${clean.region}, notes = ${clean.notes}, updated_at = now()
       WHERE id = ${id}
    `);
    if (updated.rowCount === 0) throw new CreditError("Wholesale customer not found.");
    await writeAuditLog(
      { actorUserId, action: "wholesale.customer_update", entityType: "wholesale_customer", entityId: id },
      db,
    );
  });
}

export async function updateCreditTerms(
  id: string,
  input: { creditLimit: number; paymentTermsDays: number; status: string; reason: string },
  actorUserId: string,
): Promise<void> {
  if (!isUuid(id)) throw new CreditError("Wholesale customer not found.");
  if (!Number.isFinite(input.creditLimit) || input.creditLimit < 0 || input.creditLimit > 10_000_000) {
    throw new CreditError("Enter a credit limit from 0 up to GH₵10,000,000.");
  }
  if (!Number.isInteger(input.paymentTermsDays) || input.paymentTermsDays < 0 || input.paymentTermsDays > 365) {
    throw new CreditError("Payment terms must be 0 to 365 days.");
  }
  if (!(CUSTOMER_STATUSES as readonly string[]).includes(input.status)) throw new CreditError("Pick a status.");
  const reason = input.reason.trim();
  if (reason.length < 3) throw new CreditError("Say why the credit terms are changing.");
  if (reason.length > 500) throw new CreditError("Keep the reason under 500 letters.");

  await withTransaction(async (db) => {
    const before = await db.query<{ credit_limit: string; payment_terms_days: number; status: string }>(sql`
      SELECT credit_limit::text, payment_terms_days, status FROM wholesale_customers WHERE id = ${id} FOR UPDATE
    `);
    const old = before.rows[0];
    if (!old) throw new CreditError("Wholesale customer not found.");
    const creditLimit = parseMoney(input.creditLimit);
    await db.query(sql`
      UPDATE wholesale_customers
         SET credit_limit = ${creditLimit}, payment_terms_days = ${input.paymentTermsDays},
             status = ${input.status}, updated_at = now()
       WHERE id = ${id}
    `);
    await writeAuditLog(
      {
        actorUserId,
        action: "wholesale.credit_terms",
        entityType: "wholesale_customer",
        entityId: id,
        metadata: {
          reason,
          before: { creditLimit: parseMoney(old.credit_limit), paymentTermsDays: old.payment_terms_days, status: old.status },
          after: { creditLimit, paymentTermsDays: input.paymentTermsDays, status: input.status },
        },
      },
      db,
    );
  });
}

async function lockOpenInvoices(db: Db, customerId: string) {
  const result = await db.query<{
    id: string;
    total: string;
    amount_paid: string;
    returned_value: string;
    due_date: string | null;
    created_at: string;
  }>(sql`
    SELECT o.id, o.total::text, o.amount_paid::text, o.returned_value::text, o.due_date::text, o.created_at::text
      FROM orders o
     WHERE o.wholesale_customer_id = ${customerId} AND ${OPEN_INVOICE}
     ORDER BY o.created_at
       FOR UPDATE
  `);
  return result.rows.map(
    (row): OpenInvoice => ({
      orderId: row.id,
      outstanding: amountOutstanding(parseMoney(row.total), parseMoney(row.amount_paid), parseMoney(row.returned_value)),
      dueDate: row.due_date,
      createdAt: row.created_at,
    }),
  );
}

/** Puts payment money against invoices and updates what each invoice has been paid. Orders must be locked. */
export async function allocatePayment(db: Db, paymentId: string, allocations: Allocation[]) {
  for (const allocation of allocations) {
    await db.query(sql`
      INSERT INTO payment_allocations (payment_id, order_id, amount)
      VALUES (${paymentId}, ${allocation.orderId}, ${allocation.amount})
      ON CONFLICT (payment_id, order_id) DO UPDATE SET amount = payment_allocations.amount + EXCLUDED.amount
    `);
    await adjustAmountPaid(db, allocation.orderId, allocation.amount);
  }
}

async function adjustAmountPaid(db: Db, orderId: string, delta: number) {
  const updated = await db.query<{ total: string; amount_paid: string; returned_value: string }>(sql`
    UPDATE orders
       SET amount_paid = GREATEST(0, amount_paid + ${delta}), updated_at = now()
     WHERE id = ${orderId}
     RETURNING total::text, amount_paid::text, returned_value::text
  `);
  const row = updated.rows[0];
  if (!row) return;
  const status = paymentStatusFor(parseMoney(row.total), parseMoney(row.amount_paid), parseMoney(row.returned_value));
  await db.query(sql`
    UPDATE orders SET payment_status = ${status}
     WHERE id = ${orderId} AND payment_status NOT IN ('refunded') AND payment_status <> ${status}
  `);
}

/**
 * Uses money already on the account (overpayments, earlier deposits) to pay open invoices,
 * oldest payment and oldest invoice first. The caller must hold the customer row lock.
 */
export async function applyUnappliedCredit(db: Db, customerId: string): Promise<Allocation[]> {
  const invoices = await lockOpenInvoices(db, customerId);
  if (invoices.length === 0) return [];
  const credits = await db.query<{ id: string; unapplied: string }>(sql`
    SELECT p.id, (p.amount - COALESCE(SUM(pa.amount), 0))::text AS unapplied
      FROM payments p
      LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
     WHERE p.wholesale_customer_id = ${customerId} AND p.status = 'successful'
     GROUP BY p.id
    HAVING p.amount - COALESCE(SUM(pa.amount), 0) > 0
     ORDER BY p.created_at, p.id
  `);
  const open = sortForPayment(invoices);
  const applied: Allocation[] = [];
  for (const credit of credits.rows) {
    const remaining = open.filter((invoice) => invoice.outstanding > 0);
    if (remaining.length === 0) break;
    const plan = planAllocation(parseMoney(credit.unapplied), remaining);
    await allocatePayment(db, credit.id, plan.allocations);
    for (const allocation of plan.allocations) {
      const invoice = open.find((i) => i.orderId === allocation.orderId)!;
      invoice.outstanding = parseMoney(invoice.outstanding - allocation.amount);
      applied.push(allocation);
    }
  }
  return applied;
}

export type RecordPaymentInput = {
  customerId: string;
  amount: number;
  method: string;
  reference?: string | null;
  note?: string | null;
  idempotencyKey: string;
  /** Amount per invoice chosen by staff. Empty means oldest invoices first. */
  allocations?: Allocation[];
  shiftId?: string | null;
};

export type RecordPaymentResult = {
  paymentId: string;
  duplicate: boolean;
  allocated: number;
  leftover: number;
};

export async function recordCustomerPayment(input: RecordPaymentInput, actorUserId: string): Promise<RecordPaymentResult> {
  if (!isUuid(input.customerId)) throw new CreditError("Wholesale customer not found.");
  if (!(PAYMENT_METHODS as readonly string[]).includes(input.method)) throw new CreditError("Pick how they paid.");
  const method = input.method as PaymentMethod;
  if (!Number.isFinite(input.amount) || input.amount <= 0 || input.amount > 10_000_000) {
    throw new CreditError("Enter an amount above zero.");
  }
  const amount = parseMoney(input.amount);
  const key = input.idempotencyKey.trim();
  if (key.length < 8 || key.length > 100) throw new CreditError("Reload the page and try again.");
  const reference = input.reference?.trim().slice(0, 120) || null;
  const note = input.note?.trim().slice(0, 500) || null;
  if ((method === "momo" || method === "bank_transfer" || method === "cheque") && !reference) {
    throw new CreditError("Enter the transaction ID or cheque number so the payment can be checked.");
  }

  return withTransaction(async (db) => {
    const customer = await db.query<{ id: string }>(
      sql`SELECT id FROM wholesale_customers WHERE id = ${input.customerId} FOR UPDATE`,
    );
    if (!customer.rows[0]) throw new CreditError("Wholesale customer not found.");

    const existing = await db.query<{ id: string; wholesale_customer_id: string | null; amount: string }>(sql`
      SELECT id, wholesale_customer_id, amount::text FROM payments WHERE idempotency_key = ${key}
    `);
    if (existing.rows[0]) {
      const prior = existing.rows[0];
      if (prior.wholesale_customer_id !== input.customerId || parseMoney(prior.amount) !== amount) {
        throw new CreditError("Reload the page and try again.");
      }
      return { paymentId: prior.id, duplicate: true, allocated: 0, leftover: 0 };
    }

    const invoices = await lockOpenInvoices(db, input.customerId);
    const chosen = input.allocations?.filter((a) => a.amount > 0) ?? [];
    const plan = chosen.length > 0 ? planAllocation(amount, invoices, chosen) : null;

    const inserted = await db.query<{ id: string }>(sql`
      INSERT INTO payments (order_id, wholesale_customer_id, provider, provider_ref, amount, status, method,
                            recorded_by, shift_id, idempotency_key, provider_verified, note)
      VALUES (NULL, ${input.customerId}, 'manual', ${reference}, ${amount}, 'successful', ${method},
              ${actorUserId}, ${input.shiftId ?? null}, ${key}, FALSE, ${note})
      RETURNING id
    `);
    const paymentId = inserted.rows[0]!.id;
    if (plan) await allocatePayment(db, paymentId, plan.allocations);
    await applyUnappliedCredit(db, input.customerId);

    const totals = await db.query<{ allocated: string }>(sql`
      SELECT COALESCE(SUM(amount), 0)::text AS allocated FROM payment_allocations WHERE payment_id = ${paymentId}
    `);
    const allocated = parseMoney(totals.rows[0]?.allocated ?? 0);
    await writeAuditLog(
      {
        actorUserId,
        action: "wholesale.payment",
        entityType: "wholesale_customer",
        entityId: input.customerId,
        metadata: { paymentId, amount, method, allocated, chosenSplit: Boolean(plan) },
      },
      db,
    );
    return { paymentId, duplicate: false, allocated, leftover: parseMoney(amount - allocated) };
  });
}

/**
 * Marks a recorded payment as reversed (bounced cheque, mistake) and takes its money back off
 * the invoices it paid. The payment and its allocations stay for the record.
 */
export async function reverseCustomerPayment(
  input: { paymentId: string; reason: string },
  actorUserId: string,
): Promise<{ customerId: string }> {
  if (!isUuid(input.paymentId)) throw new CreditError("Payment not found.");
  const reason = input.reason.trim();
  if (reason.length < 3) throw new CreditError("Say why the payment is being reversed.");
  if (reason.length > 500) throw new CreditError("Keep the reason under 500 letters.");

  return withTransaction(async (db) => {
    const found = await db.query<{ wholesale_customer_id: string | null }>(
      sql`SELECT wholesale_customer_id FROM payments WHERE id = ${input.paymentId}`,
    );
    const customerId = found.rows[0]?.wholesale_customer_id;
    if (!customerId) throw new CreditError("Payment not found.");
    await db.query(sql`SELECT id FROM wholesale_customers WHERE id = ${customerId} FOR UPDATE`);
    const payment = await db.query<{ status: string; provider: string; amount: string }>(sql`
      SELECT status, provider, amount::text FROM payments WHERE id = ${input.paymentId} FOR UPDATE
    `);
    const row = payment.rows[0]!;
    if (row.status !== "successful") throw new CreditError("This payment is already reversed.");
    if (row.provider !== "manual") {
      throw new CreditError("Online payments are refunded through the payment provider, not reversed here.");
    }
    const allocations = await db.query<{ order_id: string; amount: string }>(sql`
      SELECT pa.order_id, pa.amount::text FROM payment_allocations pa
       WHERE pa.payment_id = ${input.paymentId}
       ORDER BY pa.order_id
    `);
    if (allocations.rows.length > 0) {
      await db.query(sql`
        SELECT id FROM orders WHERE id = ANY(${allocations.rows.map((a) => a.order_id)}::uuid[]) ORDER BY id FOR UPDATE
      `);
    }
    for (const allocation of allocations.rows) {
      await adjustAmountPaid(db, allocation.order_id, -parseMoney(allocation.amount));
    }
    await db.query(sql`
      UPDATE payments
         SET status = 'reversed',
             note = concat_ws(E'\n', note, ${`Reversed: ${reason}`}::text),
             updated_at = now()
       WHERE id = ${input.paymentId}
    `);
    await applyUnappliedCredit(db, customerId);
    await writeAuditLog(
      {
        actorUserId,
        action: "wholesale.payment_reverse",
        entityType: "wholesale_customer",
        entityId: customerId,
        metadata: { paymentId: input.paymentId, amount: parseMoney(row.amount), reason },
      },
      db,
    );
    return { customerId };
  });
}
