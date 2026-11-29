import { randomBytes } from "node:crypto";
import { parseMoney } from "@/lib/money";
import { isReceiptToken, maskPhone, maskReference, type ReceiptKind } from "@/lib/receipt";
import { isUuid } from "@/lib/utils";
import { paymentMethodLabel } from "@/lib/wholesale-credit";
import { query, withTransaction } from "@/server/db/pool";
import { sql, type SqlQuery } from "@/server/db/sql";
import { writeAuditLog } from "@/server/auth/audit";

export type ReceiptAudience = "public" | "staff";

export type ReceiptLine = {
  name: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  retailUnitPrice: number | null;
  lineTotal: number;
  wholesale: boolean;
};

export type ReceiptPayment = {
  label: string;
  amount: number;
  reference: string | null;
  tendered: number | null;
  change: number | null;
  when: string;
  reversed: boolean;
};

export type ReceiptDocument = {
  kind: ReceiptKind;
  orderId: string;
  publicRef: string;
  invoiceNumber: string | null;
  createdAt: string;
  cashierName: string | null;
  status: string;
  paymentStatus: string;
  channel: string;
  customer: {
    name: string;
    businessName: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    taxId: string | null;
  };
  deliveryMethod: string;
  lines: ReceiptLine[];
  subtotal: number;
  discount: number;
  couponCode: string | null;
  shipping: number;
  total: number;
  savings: number;
  amountPaid: number;
  balance: number;
  dueDate: string | null;
  payments: ReceiptPayment[];
  token: string | null;
};

export type ReceiptShop = { name: string; address: string; phone: string; email: string };

type OrderRow = {
  id: string;
  public_ref: string;
  invoice_number: string | null;
  created_at: Date;
  cashier_name: string | null;
  status: string;
  payment_status: string;
  channel: string | null;
  full_name: string;
  phone: string;
  email: string | null;
  delivery_method: string;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  region: string | null;
  subtotal: string;
  discount_amount: string;
  coupon_code: string | null;
  shipping_amount: string;
  total: string;
  amount_paid: string;
  due_date: string | null;
  receipt_token: string | null;
  business_name: string | null;
  contact_name: string | null;
  wc_phone: string | null;
  wc_email: string | null;
  wc_address: string | null;
  wc_city: string | null;
  wc_region: string | null;
  tax_id: string | null;
};

function joinParts(parts: Array<string | null | undefined>): string | null {
  const text = parts.map((part) => (part ?? "").trim()).filter(Boolean).join(", ");
  return text || null;
}

async function loadOrder(where: SqlQuery): Promise<OrderRow | null> {
  const result = await query<OrderRow>(sql`
    SELECT o.id, o.public_ref, o.invoice_number, o.created_at, u.full_name AS cashier_name, o.status, o.payment_status,
           o.channel, o.full_name, o.phone, o.email, o.delivery_method, o.address_line1, o.address_line2, o.city, o.region,
           o.subtotal::text, o.discount_amount::text, o.coupon_code, o.shipping_amount::text, o.total::text,
           o.amount_paid::text, o.due_date::text, o.receipt_token,
           wc.business_name, wc.contact_name, wc.phone AS wc_phone, wc.email AS wc_email,
           wc.address_line1 AS wc_address, wc.city AS wc_city, wc.region AS wc_region, wc.tax_id
      FROM orders o
      LEFT JOIN users u ON u.id = o.cashier_user_id
      LEFT JOIN wholesale_customers wc ON wc.id = o.wholesale_customer_id
     WHERE ${where}
  `);
  return result.rows[0] ?? null;
}

async function buildDocument(row: OrderRow, audience: ReceiptAudience): Promise<ReceiptDocument> {
  const staff = audience === "staff";
  const channel = row.channel ?? "online";
  const kind: ReceiptKind = row.invoice_number ? "invoice" : "receipt";

  const [items, payments] = await Promise.all([
    query<{
      product_name: string;
      sku: string;
      quantity: number;
      unit_price: string;
      retail_unit_price: string | null;
      line_total: string;
      pricing_source: string | null;
    }>(sql`
      SELECT product_name, sku, quantity, unit_price::text, retail_unit_price::text, line_total::text, pricing_source
        FROM order_items
       WHERE order_id = ${row.id}
       ORDER BY product_name
    `),
    kind === "invoice"
      ? query<{
          amount: string;
          provider: string;
          method: string | null;
          provider_ref: string | null;
          status: string;
          amount_tendered: string | null;
          change_given: string | null;
          created_at: Date;
        }>(sql`
          SELECT pa.amount::text, p.provider, p.method, p.provider_ref, p.status, NULL::text AS amount_tendered,
                 NULL::text AS change_given, p.created_at
            FROM payment_allocations pa
            JOIN payments p ON p.id = pa.payment_id
           WHERE pa.order_id = ${row.id}
           ORDER BY p.created_at
        `)
      : query<{
          amount: string;
          provider: string;
          method: string | null;
          provider_ref: string | null;
          status: string;
          amount_tendered: string | null;
          change_given: string | null;
          created_at: Date;
        }>(sql`
          SELECT amount::text, provider, method, provider_ref, status, amount_tendered::text, change_given::text, created_at
            FROM payments
           WHERE order_id = ${row.id} AND status IN ('successful', 'refunded', 'reversed')
           ORDER BY created_at
        `),
  ]);

  const lines: ReceiptLine[] = items.rows.map((item) => ({
    name: item.product_name,
    sku: item.sku,
    quantity: item.quantity,
    unitPrice: parseMoney(item.unit_price),
    retailUnitPrice: item.retail_unit_price == null ? null : parseMoney(item.retail_unit_price),
    lineTotal: parseMoney(item.line_total),
    wholesale: item.pricing_source === "wholesale_tier",
  }));
  const savings = lines.reduce(
    (sum, line) =>
      line.retailUnitPrice != null && line.retailUnitPrice > line.unitPrice
        ? sum + (line.retailUnitPrice - line.unitPrice) * line.quantity
        : sum,
    0,
  );
  const total = parseMoney(row.total);
  const amountPaid = Math.min(total, parseMoney(row.amount_paid));
  const wholesale = row.business_name != null;
  const phone = wholesale ? row.wc_phone : row.phone;

  return {
    kind,
    orderId: row.id,
    publicRef: row.public_ref,
    invoiceNumber: row.invoice_number,
    createdAt: row.created_at.toISOString(),
    cashierName: row.cashier_name ? row.cashier_name.split(/\s+/)[0] : null,
    status: row.status,
    paymentStatus: row.payment_status,
    channel,
    customer: {
      name: wholesale ? (row.contact_name ?? row.full_name) : row.full_name,
      businessName: row.business_name,
      phone: staff ? phone || null : maskPhone(phone),
      email: staff ? (wholesale ? row.wc_email : row.email) : null,
      address: wholesale
        ? joinParts([row.wc_address, row.wc_city, row.wc_region])
        : row.delivery_method === "delivery"
          ? joinParts(staff ? [row.address_line1, row.address_line2, row.city, row.region] : [row.city, row.region])
          : null,
      taxId: row.tax_id,
    },
    deliveryMethod: row.delivery_method,
    lines,
    subtotal: parseMoney(row.subtotal),
    discount: parseMoney(row.discount_amount),
    couponCode: row.coupon_code,
    shipping: parseMoney(row.shipping_amount),
    total,
    savings: Math.round(savings * 100) / 100,
    amountPaid,
    balance: Math.round((total - amountPaid) * 100) / 100,
    dueDate: row.due_date,
    payments: payments.rows.map((payment) => ({
      label:
        payment.provider === "pos" || !payment.method
          ? paymentMethodLabel(payment.method ?? "cash")
          : payment.provider === "moolre"
            ? "Mobile money (online)"
            : paymentMethodLabel(payment.method),
      amount: parseMoney(payment.amount),
      reference: staff ? payment.provider_ref : maskReference(payment.provider_ref),
      tendered: payment.amount_tendered == null ? null : parseMoney(payment.amount_tendered),
      change: payment.change_given == null ? null : parseMoney(payment.change_given),
      when: payment.created_at.toISOString(),
      reversed: payment.status !== "successful",
    })),
    token: staff ? row.receipt_token : null,
  };
}

/** A shared receipt link. Contact details are masked because anyone holding the link can open it. */
export async function getReceiptByToken(token: string): Promise<ReceiptDocument | null> {
  if (!isReceiptToken(token)) return null;
  const row = await loadOrder(sql`o.receipt_token = ${token}`);
  return row ? buildDocument(row, "public") : null;
}

export async function getReceiptForStaff(orderId: string): Promise<ReceiptDocument | null> {
  if (!isUuid(orderId)) return null;
  const row = await loadOrder(sql`o.id = ${orderId}`);
  return row ? buildDocument(row, "staff") : null;
}

export function receiptShop(contact: {
  tradingName: string;
  addressLine1: string;
  city: string;
  phoneDisplay: string;
  email: string;
}): ReceiptShop {
  return {
    name: contact.tradingName,
    address: joinParts([contact.addressLine1, contact.city]) ?? "",
    phone: contact.phoneDisplay,
    email: contact.email,
  };
}

export class ReceiptLinkError extends Error {}

/** Till sales get a link when they are made. Online orders get one when staff first share the receipt. */
export async function ensureReceiptToken(orderId: string, actorUserId: string): Promise<string> {
  if (!isUuid(orderId)) throw new ReceiptLinkError("That order was not found.");
  return withTransaction(async (db) => {
    const found = await db.query<{ receipt_token: string | null; payment_status: string; invoice_number: string | null }>(sql`
      SELECT receipt_token, payment_status, invoice_number FROM orders WHERE id = ${orderId} FOR UPDATE
    `);
    const row = found.rows[0];
    if (!row) throw new ReceiptLinkError("That order was not found.");
    if (row.receipt_token) return row.receipt_token;
    if (!row.invoice_number && row.payment_status !== "paid") {
      throw new ReceiptLinkError("A receipt link can only be shared once the order is paid.");
    }
    const token = randomBytes(18).toString("base64url");
    await db.query(sql`UPDATE orders SET receipt_token = ${token}, updated_at = now() WHERE id = ${orderId}`);
    await writeAuditLog({ actorUserId, action: "order.receipt_link", entityType: "order", entityId: orderId }, db);
    return token;
  });
}
