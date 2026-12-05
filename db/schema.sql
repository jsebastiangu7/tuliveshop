-- ═══════════════════════════════════════════════════════════════════════════════
-- Esquema BASE de Tu Live Shop (tablas originales).
--
-- ⚠ RECONSTRUIDO A PARTIR DEL CÓDIGO: el repositorio nunca tuvo el esquema real.
--   Reemplázalo por el de producción ejecutando:  npm run db:dump-schema
--   (genera db/schema.prod.sql con pg_dump; súbelo al repositorio).
--
-- Solo se aplica en una base VACÍA (sin tabla `users`): src/schema.ts lo omite en una base existente,
-- así producción nunca recibe índices duplicados con otros nombres.
-- Se ejecuta al arrancar (src/schema.ts) ANTES de los cambios incrementales de ensureSchema().
-- Columnas agregadas después (hidden, image_url, live_code, confirmed…) NO van aquí: las agrega ensureSchema().
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS portfolios (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name              TEXT NOT NULL,
  slug              TEXT NOT NULL UNIQUE,
  bre_b_key         TEXT,
  whatsapp_number   TEXT,
  whatsapp_template TEXT,
  order_prefix      TEXT NOT NULL DEFAULT 'BOL',
  order_digits      INTEGER NOT NULL DEFAULT 5,
  order_start       INTEGER NOT NULL DEFAULT 1,
  last_live_push_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Un cliente tiene UNA fila por tienda (mismo WhatsApp, mismo correo). Por eso el correo único aplica
-- solo al personal (admin / super_admin): índice users_email_admin_unique al final y ON CONFLICT en src/seed.ts.
CREATE TABLE IF NOT EXISTS users (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id         UUID REFERENCES portfolios(id) ON DELETE CASCADE,
  role                 TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'client')),
  email                TEXT,
  password_hash        TEXT,
  pin_hash             TEXT,
  whatsapp             TEXT,
  name                 TEXT,
  city                 TEXT,
  address              TEXT,
  status               TEXT NOT NULL DEFAULT 'Activo',
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  must_change_pin      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS categories (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id  UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  category_id   UUID REFERENCES categories(id) ON DELETE SET NULL,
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

CREATE TABLE IF NOT EXISTS kits (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  price        NUMERIC(14,2) NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kit_components (
  kit_id     UUID NOT NULL REFERENCES kits(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity   INTEGER NOT NULL DEFAULT 1
);

-- Estados: draft · pending_confirm · apartada · paid · shipped · delivered · canceled · expired
CREATE TABLE IF NOT EXISTS orders (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  client_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  order_number TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'draft',
  notes        TEXT,
  expires_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID REFERENCES products(id) ON DELETE SET NULL,
  kit_id     UUID REFERENCES kits(id) ON DELETE SET NULL,
  quantity   INTEGER NOT NULL DEFAULT 1,
  price      NUMERIC(14,2) NOT NULL DEFAULT 0,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  order_id     UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount       NUMERIC(14,2) NOT NULL,
  method       TEXT,
  reference    TEXT,
  note         TEXT,
  payment_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'America/Bogota')::date),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Abonos que reporta el cliente y la tienda aprueba o rechaza: pending · approved · rejected
CREATE TABLE IF NOT EXISTS payment_reports (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  order_id     UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount       NUMERIC(14,2) NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  reported_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at  TIMESTAMPTZ
);

-- Logística: por_enviar · guardado · enviado
CREATE TABLE IF NOT EXISTS shipments (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id  UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  order_id      UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'por_enviar',
  pay_mode      TEXT,
  amount        NUMERIC(14,2) NOT NULL DEFAULT 0,
  carrier       TEXT,
  carrier_other TEXT,
  dimensions    TEXT,
  city          TEXT,
  address       TEXT,
  address_kind  TEXT,
  shipped_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS settings (
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  key          TEXT NOT NULL,
  value        TEXT,
  UNIQUE (portfolio_id, key)
);

CREATE TABLE IF NOT EXISTS device_tokens (
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  portfolio_id UUID REFERENCES portfolios(id) ON DELETE CASCADE,
  role         TEXT,
  token        TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, token)
);

CREATE TABLE IF NOT EXISTS goals (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  target       NUMERIC(14,2) NOT NULL DEFAULT 0,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS goal_payments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  goal_id      UUID NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  amount       NUMERIC(14,2) NOT NULL,
  payment_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'America/Bogota')::date),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS donations (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_id  UUID NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
  entity        TEXT,
  amount        NUMERIC(14,2) NOT NULL,
  certificate   TEXT,
  donation_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'America/Bogota')::date),
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Índices de la instalación nueva (con nombre propio: en producción no chocan con los existentes)
-- users: mismos nombres y definiciones que producción (Neon, pg_indexes verificado 2026-12-02).
-- El correo es único SOLO entre administradores; un cliente repite su correo en cada tienda.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_admin_unique ON users (email)
  WHERE role IN ('admin', 'super_admin') AND email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_portfolio ON users (portfolio_id);
CREATE INDEX IF NOT EXISTS idx_users_whatsapp ON users (whatsapp);
CREATE INDEX IF NOT EXISTS idx_users_client_email ON users (portfolio_id, LOWER(email)) WHERE role = 'client';
CREATE INDEX IF NOT EXISTS base_orders_portfolio_idx ON orders (portfolio_id, status);
CREATE INDEX IF NOT EXISTS base_orders_client_idx ON orders (client_id);
CREATE INDEX IF NOT EXISTS base_order_items_order_idx ON order_items (order_id);
CREATE INDEX IF NOT EXISTS base_order_items_product_idx ON order_items (product_id);
CREATE INDEX IF NOT EXISTS base_payments_order_idx ON payments (order_id);
CREATE INDEX IF NOT EXISTS base_payment_reports_pf_idx ON payment_reports (portfolio_id, status);
CREATE INDEX IF NOT EXISTS base_products_portfolio_idx ON products (portfolio_id);
