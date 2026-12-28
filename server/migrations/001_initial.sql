-- Money is in paise (hundredths of a rupee), so that sums are exact.
-- Prices include GST, as prices shown to consumers in India must.

-- People ------------------------------------------------------------------------------------------
CREATE TABLE roles (
  id text PRIMARY KEY,
  name text NOT NULL,
  staff boolean NOT NULL
);
CREATE TABLE permissions (
  id text PRIMARY KEY,
  description text NOT NULL
);
CREATE TABLE role_permissions (
  role_id text REFERENCES roles,
  permission_id text REFERENCES permissions,
  PRIMARY KEY (role_id, permission_id)
);
CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text UNIQUE CHECK (email = lower(email)),
  phone text UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  role_id text NOT NULL DEFAULT 'customer' REFERENCES roles,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  totp_secret text,                          -- encrypted
  totp_enabled boolean NOT NULL DEFAULT false,
  totp_last_step bigint NOT NULL DEFAULT 0,  -- a code works once
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'deleted' OR email IS NOT NULL OR phone IS NOT NULL)
);
CREATE INDEX ON users (created_at);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users,
  two_step boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sessions (user_id);
CREATE TABLE codes (                         -- six-digit codes sent by email or SMS
  id uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('register', 'reset', 'contact')),
  address text NOT NULL,
  user_id bigint REFERENCES users,
  code_hash text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON codes (address, created_at);
CREATE TABLE auth_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users,
  address text,
  event text NOT NULL,
  ip text,
  agent text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON auth_events (user_id, at);
CREATE INDEX ON auth_events (address, at);
CREATE TABLE addresses (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users,
  recipient text NOT NULL,
  phone text NOT NULL,
  line1 text NOT NULL,
  line2 text NOT NULL DEFAULT '',
  city text NOT NULL,
  state text NOT NULL,
  pin text NOT NULL CHECK (pin ~ '^[1-9][0-9]{5}$'),
  is_default boolean NOT NULL DEFAULT false
);
CREATE INDEX ON addresses (user_id);

-- Catalogue ---------------------------------------------------------------------------------------
CREATE TABLE categories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id bigint REFERENCES categories,
  name text NOT NULL,
  position int NOT NULL DEFAULT 0,
  UNIQUE NULLS NOT DISTINCT (parent_id, name),
  CHECK (parent_id <> id)
);
CREATE TABLE tax_rules (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  percent numeric(5, 2) NOT NULL CHECK (percent BETWEEN 0 AND 100)
);
CREATE TABLE products (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  category_id bigint NOT NULL REFERENCES categories,
  description text NOT NULL,
  specifications jsonb NOT NULL DEFAULT '[]',  -- [{name, value}]
  hsn text NOT NULL,                           -- goods code printed on invoices
  tax_rule_id bigint NOT NULL REFERENCES tax_rules,
  active boolean NOT NULL DEFAULT false,
  featured boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  price bigint,                                -- from here to reviews: summaries for lists, kept by the triggers below
  list_price bigint,
  variants int NOT NULL DEFAULT 0,             -- how many are for sale
  stars numeric(2, 1),
  reviews int NOT NULL DEFAULT 0,
  search tsvector GENERATED ALWAYS AS (to_tsvector('english', name || ' ' || description)) STORED
);
CREATE INDEX ON products USING gin (search);
CREATE INDEX ON products (category_id) WHERE active;
CREATE TABLE product_images (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products,
  photo text NOT NULL,
  alt text NOT NULL DEFAULT '',
  position int NOT NULL
);
CREATE INDEX ON product_images (product_id, position);
CREATE TABLE product_variants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products,
  sku text NOT NULL UNIQUE,
  attributes jsonb NOT NULL DEFAULT '{}',      -- {"Size": "M", "Colour": "Red"}
  price bigint NOT NULL CHECK (price > 0),
  list_price bigint CHECK (list_price > price),
  active boolean NOT NULL DEFAULT true,
  position int NOT NULL DEFAULT 0
);
CREATE INDEX ON product_variants (product_id, position);
CREATE INDEX ON product_variants USING gin (attributes);
CREATE FUNCTION summarise_variants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE products SET (price, list_price, variants) = (
    SELECT min(v.price), (array_agg(v.list_price ORDER BY v.price, v.id))[1], count(*) FROM product_variants v WHERE v.product_id = NEW.product_id AND v.active)
  WHERE id = NEW.product_id;
  RETURN NULL;
END $$;
CREATE TRIGGER summarise AFTER INSERT OR UPDATE OF price, list_price, active ON product_variants FOR EACH ROW EXECUTE FUNCTION summarise_variants();
CREATE TABLE inventory (
  variant_id bigint PRIMARY KEY REFERENCES product_variants,
  on_hand int NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  low_at int NOT NULL DEFAULT 3 CHECK (low_at >= 0),
  CHECK (reserved <= on_hand)                  -- the database itself refuses to oversell
);
CREATE TABLE wishlist_items (
  user_id bigint REFERENCES users,
  product_id bigint REFERENCES products,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);

-- Buying ------------------------------------------------------------------------------------------
CREATE TABLE coupons (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code = upper(code)),
  percent int CHECK (percent BETWEEN 1 AND 100),
  amount bigint CHECK (amount > 0),
  max_discount bigint CHECK (max_discount > 0),
  min_subtotal bigint NOT NULL DEFAULT 0,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  usage_limit int CHECK (usage_limit > 0),
  per_customer int NOT NULL DEFAULT 1 CHECK (per_customer > 0),
  active boolean NOT NULL DEFAULT true,
  CHECK (num_nonnulls(percent, amount) = 1),
  CHECK (ends_at > starts_at)
);
CREATE TABLE carts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL UNIQUE REFERENCES users,
  coupon_id bigint REFERENCES coupons
);
CREATE TABLE cart_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cart_id bigint NOT NULL REFERENCES carts,
  variant_id bigint NOT NULL REFERENCES product_variants,
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  UNIQUE (cart_id, variant_id)
);
CREATE TABLE counters (                        -- numbers without gaps, for invoices and receipts
  name text PRIMARY KEY,
  value bigint NOT NULL
);
CREATE SEQUENCE order_numbers START 100001;
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number text NOT NULL UNIQUE,
  user_id bigint NOT NULL REFERENCES users,
  idempotency_key uuid NOT NULL,
  fingerprint text NOT NULL,                   -- what was asked for, to tell a repeat from a new order
  status text NOT NULL DEFAULT 'pending_payment'
    CHECK (status IN ('pending_payment', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'expired')),
  subtotal bigint NOT NULL CHECK (subtotal > 0),
  discount bigint NOT NULL CHECK (discount BETWEEN 0 AND subtotal),
  shipping bigint NOT NULL CHECK (shipping >= 0),
  tax bigint NOT NULL CHECK (tax >= 0),        -- contained in the total
  total bigint NOT NULL CHECK (total = subtotal - discount + shipping),
  coupon_id bigint REFERENCES coupons,
  address jsonb NOT NULL,
  gateway_order_id text UNIQUE,
  placed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  delivered_at timestamptz,
  UNIQUE (user_id, idempotency_key),
  CHECK (status NOT IN ('confirmed', 'packed', 'shipped', 'delivered') OR paid_at IS NOT NULL)
);
CREATE INDEX ON orders (user_id, id);
CREATE INDEX ON orders (status, expires_at);
CREATE INDEX ON orders (paid_at);
CREATE INDEX ON orders (coupon_id);
CREATE TABLE order_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders,
  variant_id bigint NOT NULL REFERENCES product_variants,
  name text NOT NULL,                          -- everything as it was on the day of the order
  options text NOT NULL,
  sku text NOT NULL,
  hsn text NOT NULL,
  category text NOT NULL,
  tax_percent numeric(5, 2) NOT NULL,
  price bigint NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  discount bigint NOT NULL,
  tax bigint NOT NULL,
  total bigint NOT NULL CHECK (total = price * quantity - discount),
  UNIQUE (order_id, variant_id)
);
CREATE TABLE order_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders,
  event text NOT NULL,
  note text NOT NULL DEFAULT '',
  user_id bigint REFERENCES users,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON order_events (order_id, id);
CREATE TABLE stock_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant_id bigint NOT NULL REFERENCES product_variants,
  kind text NOT NULL CHECK (kind IN ('received', 'adjusted', 'reserved', 'released', 'sold', 'returned')),
  quantity int NOT NULL,
  on_hand int NOT NULL,                        -- afterwards
  reserved int NOT NULL,                       -- afterwards
  order_id bigint REFERENCES orders,
  user_id bigint REFERENCES users,
  note text NOT NULL DEFAULT '',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON stock_movements (variant_id, id);

-- Payments ----------------------------------------------------------------------------------------
CREATE TABLE payments (                        -- one row per attempt at the gateway
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders,
  gateway_payment_id text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending', 'captured', 'failed')),
  method text NOT NULL,
  amount bigint NOT NULL,
  error text,
  receipt text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  captured_at timestamptz
);
CREATE INDEX ON payments (order_id);
CREATE INDEX ON payments (created_at);
CREATE TABLE payment_webhooks (
  event_id text PRIMARY KEY,                   -- a repeated notification is stored once
  type text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE TABLE refunds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id bigint NOT NULL REFERENCES payments,
  order_id bigint NOT NULL REFERENCES orders,
  idempotency_key text NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'failed')),
  gateway_refund_id text UNIQUE,
  error text,
  requested_by bigint REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX ON refunds (payment_id);
CREATE INDEX ON refunds (order_id);
CREATE TABLE invoices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number text NOT NULL UNIQUE,
  order_id bigint NOT NULL UNIQUE REFERENCES orders,
  seller jsonb NOT NULL,                       -- the company's details on that day
  issued_at timestamptz NOT NULL DEFAULT now()
);

-- Delivery ----------------------------------------------------------------------------------------
CREATE TABLE shipments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL REFERENCES orders,
  direction text NOT NULL CHECK (direction IN ('out', 'return')),
  provider text NOT NULL,
  tracking_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'in_transit', 'out_for_delivery', 'delivered', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, direction)
);
CREATE TABLE shipment_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  shipment_id bigint NOT NULL REFERENCES shipments,
  status text NOT NULL,
  note text NOT NULL DEFAULT '',
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON shipment_events (shipment_id, id);
CREATE TABLE returns (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id bigint NOT NULL UNIQUE REFERENCES orders,
  reason text NOT NULL,
  items jsonb NOT NULL,                        -- [{item, quantity}]
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'received')),
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Talking to customers ----------------------------------------------------------------------------
CREATE TABLE reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id bigint NOT NULL REFERENCES products,
  user_id bigint NOT NULL REFERENCES users,
  stars int NOT NULL CHECK (stars BETWEEN 1 AND 5),
  text text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting', 'published', 'hidden')),
  written_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, user_id)
);
CREATE FUNCTION summarise_reviews() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  product bigint := coalesce(NEW.product_id, OLD.product_id);
BEGIN
  UPDATE products SET (stars, reviews) = (SELECT round(avg(r.stars), 1), count(*) FROM reviews r WHERE r.product_id = product AND r.status = 'published') WHERE id = product;
  RETURN NULL;
END $$;
CREATE TRIGGER summarise AFTER INSERT OR UPDATE OF stars, status OR DELETE ON reviews FOR EACH ROW EXECUTE FUNCTION summarise_reviews();
CREATE TABLE notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users,
  subject text NOT NULL,
  text text NOT NULL,
  link text NOT NULL DEFAULT '',
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON notifications (user_id, id);
CREATE TABLE support_tickets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users,             -- empty for enquiries by visitors
  name text NOT NULL,
  contact text NOT NULL,
  subject text NOT NULL,
  order_id bigint REFERENCES orders,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON support_tickets (status, updated_at);
CREATE INDEX ON support_tickets (user_id);
CREATE TABLE ticket_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id bigint NOT NULL REFERENCES support_tickets,
  user_id bigint REFERENCES users,
  staff boolean NOT NULL,
  text text NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON ticket_messages (ticket_id, id);

-- The company -------------------------------------------------------------------------------------
CREATE TABLE company_details (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  details jsonb NOT NULL
);
CREATE TABLE settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  settings jsonb NOT NULL
);
CREATE TABLE website_content (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('page', 'news', 'faq', 'announcement')),
  slug text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  position int NOT NULL DEFAULT 0,
  published boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, slug)
);

-- Behind the scenes -------------------------------------------------------------------------------
CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint REFERENCES users,             -- empty for the system itself
  action text NOT NULL,
  entity text NOT NULL,
  entity_id text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  ip text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (entity, entity_id);
CREATE INDEX ON audit_logs (user_id, at);
CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% can only be added to', TG_TABLE_NAME;
END $$;
CREATE TRIGGER only_add BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER only_add BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TABLE backups (                         -- written by ops/backup.sh
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file text NOT NULL,
  bytes bigint NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz                       -- when it was last restored as a test
);
CREATE TABLE jobs (                            -- work done outside the request, with retries
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL,
  data jsonb NOT NULL,
  unique_key text UNIQUE,
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  failed_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON jobs (run_at) WHERE failed_at IS NULL;

-- Starting data -----------------------------------------------------------------------------------
INSERT INTO permissions VALUES
  ('dashboard', 'See the dashboard'),
  ('products', 'Add and change products and categories'),
  ('prices', 'Change prices, taxes and coupons'),
  ('inventory', 'Change stock'),
  ('orders', 'Handle orders, shipments and returns'),
  ('refunds', 'Refund payments'),
  ('customers', 'See and suspend customers'),
  ('support', 'Answer customers and moderate reviews'),
  ('content', 'Change company details and pages'),
  ('reports', 'See and export reports'),
  ('settings', 'Change shipping, cancellation and other rules'),
  ('staff', 'Give and take away staff roles'),
  ('audit', 'See the activity log');
INSERT INTO roles VALUES
  ('customer', 'Customer', false), ('administrator', 'Administrator', true), ('super_administrator', 'Super administrator', true),
  ('inventory_manager', 'Inventory manager', true), ('order_manager', 'Order manager', true), ('support', 'Customer support', true);
INSERT INTO role_permissions
  SELECT 'super_administrator', id FROM permissions
  UNION ALL SELECT 'administrator', id FROM permissions WHERE id NOT IN ('staff', 'settings')
  UNION ALL SELECT 'inventory_manager', unnest(ARRAY['dashboard', 'products', 'inventory'])
  UNION ALL SELECT 'order_manager', unnest(ARRAY['dashboard', 'orders', 'refunds', 'support'])
  UNION ALL SELECT 'support', unnest(ARRAY['dashboard', 'support', 'customers']);
INSERT INTO tax_rules (name, percent) VALUES ('GST 0%', 0), ('GST 3%', 3), ('GST 5%', 5), ('GST 18%', 18), ('GST 40%', 40);
