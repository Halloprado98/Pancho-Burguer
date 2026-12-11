CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  sess JSONB NOT NULL,
  expire TIMESTAMP NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expire ON sessions(expire);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  category TEXT NOT NULL,
  price_from BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  image_key TEXT
);

CREATE TABLE IF NOT EXISTS delivery_zones (
  id SERIAL PRIMARY KEY,
  min_km NUMERIC NOT NULL,
  max_km NUMERIC,
  fee_cents INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  street TEXT NOT NULL,
  number TEXT NOT NULL,
  neighbourhood TEXT NOT NULL,
  city TEXT NOT NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Clientes: observações/promoção do dono e recuperação de senha.
-- A senha temporária nunca é guardada em texto puro: só o hash, com
-- expiração curta, uso único e troca obrigatória no primeiro login.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS promotion_note TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS temp_password_hash TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS temp_password_expires_at TIMESTAMP;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS temp_password_used_at TIMESTAMP;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS password_reset_requested_at TIMESTAMP;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS password_reset_window_start TIMESTAMP;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS password_reset_request_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id),
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  address_text TEXT NOT NULL,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  items_json TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL,
  delivery_fee_cents INTEGER,
  total_cents INTEGER NOT NULL,
  payment_method TEXT NOT NULL,
  cash_amount_cents INTEGER,
  change_cents INTEGER,
  pix_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'new',
  notes TEXT NOT NULL,
  printed_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_events (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  status TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Google + e-mail, Turbine e programa de pontos (2026-12-07)
ALTER TABLE customers ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS google_sub TEXT;
ALTER TABLE customers ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE customers ALTER COLUMN password_hash DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_email_lower ON customers (LOWER(email)) WHERE email IS NOT NULL AND email <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_google_sub ON customers (google_sub) WHERE google_sub IS NOT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS turbine BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_discount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_redeemed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_earned INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS points_ledger (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  order_id INTEGER REFERENCES orders(id),
  points INTEGER NOT NULL,
  type TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_points_order_type ON points_ledger(order_id, type) WHERE order_id IS NOT NULL AND type IN ('earn','redeem','refund','reversal');
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Pix automático (Mercado Pago), anti-duplicado e trava de login (2026-12-07)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_request_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_provider TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_payment_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_status TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_qr_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_qr_code_base64 TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_ticket_url TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pix_expires_at TIMESTAMP;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_request_id ON orders(client_request_id) WHERE client_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_pix_payment_id ON orders(pix_payment_id) WHERE pix_payment_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Taxa por rota de rua e teto de entrega (2026-12-07)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_route_km DOUBLE PRECISION;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_route_provider TEXT;


-- Estoque simples, tempo estimado e exceções (2026-12-07)
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_quantity INTEGER;
ALTER TABLE products ADD COLUMN IF NOT EXISTS sold_out_date DATE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_minutes_min INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_minutes_max INTEGER;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_restored BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS exception_events (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  order_id INTEGER REFERENCES orders(id),
  customer_phone TEXT,
  details TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_exception_events_created ON exception_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_exception_events_type ON exception_events(type);

-- Estoque de insumos / gestão (2026-12-08)
-- current_stock NULL = saldo inicial ainda não lançado: não baixa nem alerta.
CREATE TABLE IF NOT EXISTS ingredients (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'un',
  current_stock NUMERIC,
  min_stock NUMERIC NOT NULL DEFAULT 0,
  cost_cents_per_unit NUMERIC NOT NULL DEFAULT 0,
  supplier TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'outros',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE ingredients ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'outros';
CREATE INDEX IF NOT EXISTS idx_ingredients_category ON ingredients(category, active, name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_name_lower ON ingredients (LOWER(name));
CREATE TABLE IF NOT EXISTS product_recipes (
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  ingredient_id INTEGER NOT NULL REFERENCES ingredients(id),
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (product_id, ingredient_id)
);
CREATE TABLE IF NOT EXISTS stock_purchases (
  id SERIAL PRIMARY KEY,
  supplier TEXT NOT NULL DEFAULT '',
  invoice_key TEXT NOT NULL DEFAULT '',
  invoice_url TEXT NOT NULL DEFAULT '',
  total_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  month_key TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS stock_movements (
  id SERIAL PRIMARY KEY,
  ingredient_id INTEGER NOT NULL REFERENCES ingredients(id),
  order_id INTEGER REFERENCES orders(id),
  purchase_id INTEGER REFERENCES stock_purchases(id),
  type TEXT NOT NULL,
  quantity_delta NUMERIC NOT NULL,
  unit_cost_cents NUMERIC NOT NULL DEFAULT 0,
  total_cost_cents INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  month_key TEXT NOT NULL,
  idempotency_key TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_movements_idempotency
  ON stock_movements(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_month ON stock_movements(month_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_ingredient ON stock_movements(ingredient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_order ON stock_movements(order_id);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ingredient_stock_applied_at TIMESTAMP;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ingredient_stock_reversed_at TIMESTAMP;
