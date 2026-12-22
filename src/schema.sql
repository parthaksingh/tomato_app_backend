CREATE TABLE IF NOT EXISTS actors (
  id text PRIMARY KEY, role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name text NOT NULL, capacity integer NOT NULL DEFAULT 0 CHECK (capacity >= 0),
  lat double precision, lng double precision, location_at timestamptz,
  active_orders integer NOT NULL DEFAULT 0 CHECK (active_orders >= 0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, customer_id text NOT NULL REFERENCES actors(id), restaurant_id text NOT NULL REFERENCES actors(id),
  status text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  total integer NOT NULL CHECK (total >= 0), lat double precision NOT NULL, lng double precision NOT NULL,
  rider_id text REFERENCES actors(id), idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders(customer_id, created_at DESC);
CREATE TABLE IF NOT EXISTS offers (
  id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id), rider_id text NOT NULL REFERENCES actors(id),
  status text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(order_id, rider_id)
);
CREATE INDEX IF NOT EXISTS offers_pending_idx ON offers(status, expires_at);
CREATE TABLE IF NOT EXISTS payment_events (id text PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS dispatch_jobs (order_id text PRIMARY KEY REFERENCES orders(id), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS order_events (id bigserial PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id), event jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
