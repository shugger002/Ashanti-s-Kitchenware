-- POS, wholesale, shifts and returns share the existing catalogue, inventory, orders and payments.
-- Additive only: every new column has a default or is nullable, so current checkout keeps working.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Catalogue -----------------------------------------------------------------

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS cost_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS wholesale_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS wholesale_min_qty INTEGER,
  ADD COLUMN IF NOT EXISTS unit_label TEXT NOT NULL DEFAULT 'piece';

ALTER TABLE products
  ADD CONSTRAINT products_cost_price_nonneg CHECK (cost_price IS NULL OR cost_price >= 0),
  ADD CONSTRAINT products_wholesale_min_qty_pos CHECK (wholesale_min_qty IS NULL OR wholesale_min_qty >= 1),
  ADD CONSTRAINT products_unit_label_length CHECK (char_length(unit_label) BETWEEN 1 AND 30);

CREATE TABLE wholesale_price_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  min_qty INTEGER NOT NULL,
  max_qty INTEGER,
  unit_price NUMERIC(12, 2) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wholesale_tiers_min_pos CHECK (min_qty >= 1),
  CONSTRAINT wholesale_tiers_max_gte_min CHECK (max_qty IS NULL OR max_qty >= min_qty),
  CONSTRAINT wholesale_tiers_price_nonneg CHECK (unit_price >= 0),
  CONSTRAINT wholesale_tiers_no_overlap EXCLUDE USING gist (
    product_id WITH =,
    int4range(min_qty, max_qty, '[]') WITH &&
  ) WHERE (is_active)
);

CREATE INDEX wholesale_tiers_product_idx ON wholesale_price_tiers (product_id, min_qty) WHERE is_active;

-- Wholesale customers -------------------------------------------------------

CREATE TABLE wholesale_customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID UNIQUE REFERENCES customers (id) ON DELETE SET NULL,
  business_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT,
  tax_id TEXT,
  address_line1 TEXT,
  city TEXT,
  region TEXT,
  credit_limit NUMERIC(12, 2) NOT NULL DEFAULT 0,
  payment_terms_days INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT,
  created_by UUID REFERENCES users (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wholesale_customers_credit_nonneg CHECK (credit_limit >= 0),
  CONSTRAINT wholesale_customers_terms CHECK (payment_terms_days BETWEEN 0 AND 365),
  CONSTRAINT wholesale_customers_status CHECK (status IN ('active', 'on_hold', 'blocked')),
  CONSTRAINT wholesale_customers_name_length CHECK (char_length(business_name) BETWEEN 2 AND 160)
);

CREATE INDEX wholesale_customers_name_idx ON wholesale_customers ((lower(business_name)));
CREATE INDEX wholesale_customers_phone_idx ON wholesale_customers (phone);

-- Staff: roles, shifts, approvals -------------------------------------------

INSERT INTO roles (slug, name) VALUES ('cashier', 'Cashier') ON CONFLICT (slug) DO NOTHING;
UPDATE roles SET name = 'Owner' WHERE slug = 'super_admin';
UPDATE roles SET name = 'Manager' WHERE slug = 'store_admin';

CREATE TABLE shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cashier_user_id UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'open',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  opening_float NUMERIC(12, 2) NOT NULL DEFAULT 0,
  closed_at TIMESTAMPTZ,
  closed_by UUID REFERENCES users (id) ON DELETE SET NULL,
  expected_cash NUMERIC(12, 2),
  counted_cash NUMERIC(12, 2),
  variance NUMERIC(12, 2),
  notes TEXT,
  CONSTRAINT shifts_status CHECK (status IN ('open', 'closed')),
  CONSTRAINT shifts_float_nonneg CHECK (opening_float >= 0),
  CONSTRAINT shifts_counted_nonneg CHECK (counted_cash IS NULL OR counted_cash >= 0),
  CONSTRAINT shifts_closed_shape CHECK (
    (status = 'open' AND closed_at IS NULL)
    OR (status = 'closed' AND closed_at IS NOT NULL AND counted_cash IS NOT NULL AND expected_cash IS NOT NULL)
  )
);

CREATE UNIQUE INDEX shifts_one_open_per_cashier ON shifts (cashier_user_id) WHERE status = 'open';
CREATE INDEX shifts_opened_at_idx ON shifts (opened_at DESC);

CREATE TABLE approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  requested_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  approved_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT approvals_kind CHECK (
    kind IN ('price_override', 'discount', 'credit_limit', 'refund', 'void', 'stock_adjustment', 'cash_out')
  ),
  CONSTRAINT approvals_two_people CHECK (approved_by <> requested_by),
  CONSTRAINT approvals_reason_length CHECK (char_length(reason) BETWEEN 3 AND 500)
);

CREATE INDEX approvals_created_at_idx ON approvals (created_at DESC);

CREATE TABLE cash_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id UUID NOT NULL REFERENCES shifts (id) ON DELETE RESTRICT,
  kind TEXT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  reason TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  approval_id UUID REFERENCES approvals (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cash_movements_kind CHECK (kind IN ('pay_in', 'pay_out', 'drop')),
  CONSTRAINT cash_movements_amount_pos CHECK (amount > 0)
);

CREATE INDEX cash_movements_shift_idx ON cash_movements (shift_id, created_at);

-- Orders: one table for online, POS retail and wholesale sales ----------------

CREATE SEQUENCE IF NOT EXISTS invoice_number_seq START 1001;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'online',
  ADD COLUMN IF NOT EXISTS wholesale_customer_id UUID REFERENCES wholesale_customers (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS cashier_user_id UUID REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shifts (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS due_date DATE,
  ADD COLUMN IF NOT EXISTS invoice_number TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS receipt_token TEXT UNIQUE;

UPDATE orders SET amount_paid = total WHERE payment_status = 'paid' AND amount_paid = 0;

ALTER TABLE orders
  ADD CONSTRAINT orders_channel CHECK (channel IN ('online', 'pos_retail', 'pos_wholesale')),
  ADD CONSTRAINT orders_wholesale_has_customer CHECK (channel <> 'pos_wholesale' OR wholesale_customer_id IS NOT NULL),
  ADD CONSTRAINT orders_amount_paid_range CHECK (amount_paid >= 0 AND amount_paid <= total);

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status;
ALTER TABLE orders ADD CONSTRAINT orders_payment_status CHECK (
  payment_status IN ('unpaid', 'pending', 'partially_paid', 'paid', 'failed', 'refunded')
);

CREATE INDEX orders_channel_idx ON orders (channel, created_at DESC);
CREATE INDEX orders_wholesale_customer_idx ON orders (wholesale_customer_id, created_at DESC)
  WHERE wholesale_customer_id IS NOT NULL;
CREATE INDEX orders_shift_idx ON orders (shift_id) WHERE shift_id IS NOT NULL;

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS pricing_source TEXT NOT NULL DEFAULT 'retail',
  ADD COLUMN IF NOT EXISTS wholesale_tier_id UUID REFERENCES wholesale_price_tiers (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS retail_unit_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS approval_id UUID REFERENCES approvals (id) ON DELETE SET NULL;

ALTER TABLE order_items
  ADD CONSTRAINT order_items_pricing_source CHECK (
    pricing_source IN ('retail', 'sale', 'variant', 'wholesale_tier', 'override')
  ),
  ADD CONSTRAINT order_items_discount_nonneg CHECK (discount_amount >= 0),
  ADD CONSTRAINT order_items_unit_cost_nonneg CHECK (unit_cost IS NULL OR unit_cost >= 0);

-- Payments: instalments and one payment spread over several invoices ---------

ALTER TABLE payments ALTER COLUMN order_id DROP NOT NULL;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS wholesale_customer_id UUID REFERENCES wholesale_customers (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS method TEXT,
  ADD COLUMN IF NOT EXISTS recorded_by UUID REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shifts (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS amount_tendered NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS change_given NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS provider_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS note TEXT;

UPDATE payments
   SET provider_verified = TRUE, method = 'online'
 WHERE provider IN ('moolre', 'paystack', 'hubtel') AND status = 'successful' AND method IS NULL;
UPDATE payments SET method = 'manual' WHERE provider = 'manual' AND method IS NULL;

ALTER TABLE payments
  ADD CONSTRAINT payments_has_target CHECK (order_id IS NOT NULL OR wholesale_customer_id IS NOT NULL),
  ADD CONSTRAINT payments_method CHECK (
    method IS NULL OR method IN ('online', 'momo', 'card', 'cash', 'bank_transfer', 'cheque', 'manual')
  ),
  ADD CONSTRAINT payments_cash_fields CHECK (
    (amount_tendered IS NULL OR amount_tendered >= 0) AND (change_given IS NULL OR change_given >= 0)
  );

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status;
ALTER TABLE payments ADD CONSTRAINT payments_status CHECK (
  status IN ('initialized', 'pending', 'successful', 'failed', 'refunded', 'reversed')
);

CREATE INDEX payments_wholesale_customer_idx ON payments (wholesale_customer_id, created_at DESC)
  WHERE wholesale_customer_id IS NOT NULL;
CREATE INDEX payments_shift_idx ON payments (shift_id) WHERE shift_id IS NOT NULL;

CREATE TABLE payment_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES payments (id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  amount NUMERIC(12, 2) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_allocations_amount_pos CHECK (amount > 0),
  CONSTRAINT payment_allocations_unique UNIQUE (payment_id, order_id)
);

CREATE INDEX payment_allocations_order_idx ON payment_allocations (order_id);

-- Returns --------------------------------------------------------------------

CREATE TABLE returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  processed_by UUID NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  approval_id UUID REFERENCES approvals (id) ON DELETE SET NULL,
  shift_id UUID REFERENCES shifts (id) ON DELETE SET NULL,
  refund_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  refund_method TEXT,
  reason TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT returns_refund_nonneg CHECK (refund_amount >= 0),
  CONSTRAINT returns_refund_method CHECK (
    refund_method IS NULL OR refund_method IN ('momo', 'card', 'cash', 'bank_transfer', 'store_credit', 'none')
  )
);

CREATE INDEX returns_order_idx ON returns (order_id);

CREATE TABLE return_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id UUID NOT NULL REFERENCES returns (id) ON DELETE CASCADE,
  order_item_id UUID NOT NULL REFERENCES order_items (id) ON DELETE RESTRICT,
  inventory_id UUID REFERENCES inventory (id) ON DELETE SET NULL,
  quantity INTEGER NOT NULL,
  condition TEXT NOT NULL,
  CONSTRAINT return_items_qty_pos CHECK (quantity > 0),
  CONSTRAINT return_items_condition CHECK (condition IN ('restock', 'damaged'))
);

CREATE INDEX return_items_order_item_idx ON return_items (order_item_id);

-- Stock ledger ---------------------------------------------------------------

ALTER TABLE inventory_movements
  ADD COLUMN IF NOT EXISTS on_hand_before INTEGER,
  ADD COLUMN IF NOT EXISTS on_hand_after INTEGER;

ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS inventory_movements_source;
ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movements_source CHECK (
  source IN (
    'sale', 'adjustment', 'reservation', 'reservation_release', 'restock', 'pos_sync',
    'pos_sale', 'wholesale_sale', 'return', 'damaged', 'reversal', 'stock_count'
  )
);

CREATE INDEX IF NOT EXISTS inventory_movements_order_idx ON inventory_movements (order_id) WHERE order_id IS NOT NULL;

-- New tables stay closed to the public Supabase API, like the rest -----------

ALTER TABLE wholesale_price_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE wholesale_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE cash_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE return_items ENABLE ROW LEVEL SECURITY;
