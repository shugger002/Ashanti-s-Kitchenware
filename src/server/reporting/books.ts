import { parseMoney } from "@/lib/money";
import { reportWindow, type ReportWindow } from "@/lib/report-range";
import { query } from "@/server/db/pool";
import { sql } from "@/server/db/sql";

const CHANNELS = ["online", "pos_retail", "pos_wholesale"] as const;
export type BooksChannel = (typeof CHANNELS)[number];

const OPEN_SALE = sql`o.status NOT IN ('cancelled', 'refunded', 'pending_payment')`;
const STILL_OWED = sql`GREATEST(0, o.total - o.returned_value - o.amount_paid)`;

export type ChannelBooks = {
  channel: BooksChannel;
  invoices: number;
  invoiced: number;
  collected: number;
  owed: number;
};

export type BooksReport = {
  window: ReportWindow;
  channels: ChannelBooks[];
  invoiced: number;
  collected: number;
  owed: number;
  taken: { method: string; amount: number }[];
  takenTotal: number;
  aging: { current: number; d30: number; d60: number; d61: number };
  cashiers: { name: string; invoices: number; invoiced: number; collected: number; owed: number }[];
  /** Null when no sold line in the window has a cost price. A partial figure is labelled by the page. */
  profit: { amount: number; covered: number; lines: number } | null;
  wholesaleCustomers: { id: string; name: string; invoiced: number; collected: number; owed: number }[];
  wholesaleProducts: { name: string; quantity: number; total: number }[];
  fulfilment: { collected: number; pickupWaiting: number; deliveryWaiting: number; delivered: number };
};

function orderWindow(from: string, to: string) {
  return sql`(o.created_at AT TIME ZONE 'Africa/Accra')::date BETWEEN ${from}::date AND ${to}::date`;
}

export async function booksReport(
  range: string | undefined,
  custom?: { from?: string; to?: string },
  now = new Date(),
): Promise<BooksReport> {
  const window = reportWindow(range, now, custom);
  const when = orderWindow(window.from, window.to);
  const payWhen = sql`(p.created_at AT TIME ZONE 'Africa/Accra')::date BETWEEN ${window.from}::date AND ${window.to}::date`;
  const today = sql`(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date`;

  const [channels, taken, aging, cashiers, profit, customers, products, fulfilment] = await Promise.all([
    query<{ channel: string; invoices: string; invoiced: string; collected: string; owed: string }>(sql`
      SELECT o.channel, count(*)::text AS invoices,
             COALESCE(SUM(o.total), 0)::text AS invoiced,
             COALESCE(SUM(o.amount_paid), 0)::text AS collected,
             COALESCE(SUM(${STILL_OWED}), 0)::text AS owed
        FROM orders o
       WHERE ${OPEN_SALE} AND ${when}
       GROUP BY o.channel
    `),
    query<{ method: string; amount: string }>(sql`
      SELECT COALESCE(p.method, 'other') AS method, COALESCE(SUM(p.amount), 0)::text AS amount
        FROM payments p
       WHERE p.status = 'successful' AND p.provider <> 'return' AND ${payWhen}
       GROUP BY 1
       ORDER BY SUM(p.amount) DESC
    `),
    query<{ bucket: string; owed: string }>(sql`
      SELECT CASE
               WHEN o.due_date IS NULL OR o.due_date >= ${today} THEN 'current'
               WHEN o.due_date >= ${today} - 30 THEN 'd30'
               WHEN o.due_date >= ${today} - 60 THEN 'd60'
               ELSE 'd61'
             END AS bucket,
             COALESCE(SUM(${STILL_OWED}), 0)::text AS owed
        FROM orders o
       WHERE o.channel = 'pos_wholesale'
         AND o.status NOT IN ('cancelled', 'refunded')
         AND (o.amount_paid + o.returned_value) < o.total
       GROUP BY 1
    `),
    query<{ name: string; invoices: string; invoiced: string; collected: string; owed: string }>(sql`
      SELECT u.full_name AS name, count(*)::text AS invoices,
             COALESCE(SUM(o.total), 0)::text AS invoiced,
             COALESCE(SUM(o.amount_paid), 0)::text AS collected,
             COALESCE(SUM(${STILL_OWED}), 0)::text AS owed
        FROM orders o
        JOIN users u ON u.id = o.cashier_user_id
       WHERE ${OPEN_SALE} AND ${when}
       GROUP BY u.id, u.full_name
       ORDER BY SUM(o.total) DESC
       LIMIT 20
    `),
    query<{ lines: string; covered: string; profit: string }>(sql`
      SELECT count(*)::text AS lines,
             count(*) FILTER (WHERE oi.unit_cost IS NOT NULL)::text AS covered,
             COALESCE(SUM((oi.unit_price - oi.unit_cost) * oi.quantity) FILTER (WHERE oi.unit_cost IS NOT NULL), 0)::text AS profit
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
       WHERE ${OPEN_SALE} AND ${when}
    `),
    query<{ id: string; name: string; invoiced: string; collected: string; owed: string }>(sql`
      SELECT c.id, c.business_name AS name,
             COALESCE(SUM(o.total), 0)::text AS invoiced,
             COALESCE(SUM(o.amount_paid), 0)::text AS collected,
             COALESCE(SUM(${STILL_OWED}), 0)::text AS owed
        FROM orders o
        JOIN wholesale_customers c ON c.id = o.wholesale_customer_id
       WHERE o.channel = 'pos_wholesale' AND ${OPEN_SALE} AND ${when}
       GROUP BY c.id, c.business_name
       ORDER BY SUM(o.total) DESC
       LIMIT 8
    `),
    query<{ name: string; quantity: string; total: string }>(sql`
      SELECT oi.product_name AS name, COALESCE(SUM(oi.quantity), 0)::text AS quantity,
             COALESCE(SUM(oi.line_total), 0)::text AS total
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
       WHERE o.channel = 'pos_wholesale' AND ${OPEN_SALE} AND ${when}
       GROUP BY oi.product_name
       ORDER BY SUM(oi.quantity) DESC
       LIMIT 8
    `),
    query<{ collected: string; pickup_waiting: string; delivery_waiting: string; delivered: string }>(sql`
      SELECT count(*) FILTER (WHERE o.status = 'collected')::text AS collected,
             count(*) FILTER (
               WHERE o.delivery_method = 'collection' AND o.status NOT IN ('collected', 'cancelled', 'refunded')
             )::text AS pickup_waiting,
             count(*) FILTER (
               WHERE o.delivery_method = 'delivery' AND o.status NOT IN ('delivered', 'cancelled', 'refunded')
             )::text AS delivery_waiting,
             count(*) FILTER (WHERE o.delivery_method = 'delivery' AND o.status = 'delivered')::text AS delivered
        FROM orders o
       WHERE o.channel = 'pos_wholesale' AND o.status NOT IN ('cancelled', 'refunded') AND ${when}
    `),
  ]);

  const found = new Map(channels.rows.map((row) => [row.channel, row]));
  const channelRows: ChannelBooks[] = CHANNELS.map((channel) => {
    const row = found.get(channel);
    return {
      channel,
      invoices: Number(row?.invoices ?? 0),
      invoiced: parseMoney(row?.invoiced ?? 0),
      collected: parseMoney(row?.collected ?? 0),
      owed: parseMoney(row?.owed ?? 0),
    };
  });
  const aged = new Map(aging.rows.map((row) => [row.bucket, parseMoney(row.owed)]));
  const profitRow = profit.rows[0];
  const covered = Number(profitRow?.covered ?? 0);
  const lines = Number(profitRow?.lines ?? 0);
  const fulfil = fulfilment.rows[0];
  return {
    window,
    channels: channelRows,
    invoiced: channelRows.reduce((sum, row) => sum + row.invoiced, 0),
    collected: channelRows.reduce((sum, row) => sum + row.collected, 0),
    owed: channelRows.reduce((sum, row) => sum + row.owed, 0),
    taken: taken.rows.map((row) => ({ method: row.method, amount: parseMoney(row.amount) })),
    takenTotal: taken.rows.reduce((sum, row) => sum + parseMoney(row.amount), 0),
    aging: {
      current: aged.get("current") ?? 0,
      d30: aged.get("d30") ?? 0,
      d60: aged.get("d60") ?? 0,
      d61: aged.get("d61") ?? 0,
    },
    cashiers: cashiers.rows.map((row) => ({
      name: row.name,
      invoices: Number(row.invoices),
      invoiced: parseMoney(row.invoiced),
      collected: parseMoney(row.collected),
      owed: parseMoney(row.owed),
    })),
    profit: covered > 0 ? { amount: parseMoney(profitRow?.profit ?? 0), covered, lines } : null,
    wholesaleCustomers: customers.rows.map((row) => ({
      id: row.id,
      name: row.name,
      invoiced: parseMoney(row.invoiced),
      collected: parseMoney(row.collected),
      owed: parseMoney(row.owed),
    })),
    wholesaleProducts: products.rows.map((row) => ({
      name: row.name,
      quantity: Number(row.quantity),
      total: parseMoney(row.total),
    })),
    fulfilment: {
      collected: Number(fulfil?.collected ?? 0),
      pickupWaiting: Number(fulfil?.pickup_waiting ?? 0),
      deliveryWaiting: Number(fulfil?.delivery_waiting ?? 0),
      delivered: Number(fulfil?.delivered ?? 0),
    },
  };
}
