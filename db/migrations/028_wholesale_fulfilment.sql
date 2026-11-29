-- Who receives a wholesale delivery, and when they asked for it.
-- Pickup and walk-out orders leave these empty. Existing orders are unchanged.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS recipient_name TEXT,
  ADD COLUMN IF NOT EXISTS recipient_phone TEXT,
  ADD COLUMN IF NOT EXISTS requested_delivery_on DATE,
  ADD COLUMN IF NOT EXISTS returned_value NUMERIC(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_returned_value_nonneg;
ALTER TABLE orders
  ADD CONSTRAINT orders_returned_value_nonneg CHECK (returned_value >= 0);

ALTER TABLE returns
  ADD COLUMN IF NOT EXISTS goods_value NUMERIC(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE returns DROP CONSTRAINT IF EXISTS returns_goods_value_nonneg;
ALTER TABLE returns
  ADD CONSTRAINT returns_goods_value_nonneg CHECK (goods_value >= 0);
