-- Baseline schema for tests (and fresh installs).
-- The production database was created by hand; src/schema.ts (ensureSchema) only applies
-- ALTERs/CREATE IF NOT EXISTS on top of these tables. Only the columns the code actually uses
-- are defined here. Run this file first, then ensureSchema().
-- Requires PostgreSQL 13+ (gen_random_uuid() is built in).

CREATE TABLE IF NOT EXISTS portfolios (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL UNIQUE,
  bre_b_key       TEXT,
  whatsapp_number TEXT,
  order_prefix    TEXT NOT NULL DEFAULT 'BOL',
  order_digits    INTEGER NOT NULL DEFAULT 5,
  order_start     INTEGER NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id         UUID REFERENCES portfolios(id) ON DELETE CASCADE,
  role                 TEXT NOT NULL,                 -- 'super_admin' | 'admin' | 'client'
  email                TEXT,                          -- not unique: a client has one row per store with the same email
  password_hash        TEXT,                          -- admins
  whatsapp             TEXT,                          -- clients (digits only)
  pin_hash             TEXT,                          -- clients
  name                 TEXT NOT NULL,
  city                 TEXT,
  address              TEXT,
  status               TEXT NOT NULL DEFAULT 'Activo',
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  must_change_pin      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS users_whatsapp_idx ON users (whatsapp) WHERE role = 'client';
CREATE INDEX IF NOT EXISTS users_email_idx ON users (LOWER(email));

CREATE TABLE IF NOT EXISTS products (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id  UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  category_id   UUID,
  name          TEXT NOT NULL,
  code          TEXT,
  cost          NUMERIC(14,2) NOT NULL DEFAULT 0,
  shipping_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
  price         NUMERIC(14,2) NOT NULL DEFAULT 0,
  stock         INTEGER NOT NULL DEFAULT 0,
  min_stock     INTEGER NOT NULL DEFAULT 0,
  purchase_date DATE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL,
  product_id UUID REFERENCES products(id),
  kit_id     UUID,
  quantity   INTEGER NOT NULL DEFAULT 1,
  price      NUMERIC(14,2) NOT NULL DEFAULT 0,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
