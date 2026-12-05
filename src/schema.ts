import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pool } from './db.js';

/**
 * Tablas base (db/schema.sql), SOLO en una base vacía (sin tabla `users`). En una base existente
 * (producción) no se ejecuta: sus índices tienen otros nombres y se crearían duplicados.
 * Si falla, se avisa y se sigue con los cambios incrementales.
 */
async function ensureBaseTables() {
  try {
    const { rows: [r] } = await pool.query(`SELECT to_regclass('users') IS NOT NULL AS ok`);
    if (r?.ok) return;
    const sql = await readFile(path.join(process.cwd(), 'db', 'schema.sql'), 'utf8');
    await pool.query(sql);
  } catch (e: any) {
    console.error('⚠ Esquema base (db/schema.sql) no se pudo aplicar:', e.message);
  }
}

/** Cambios de esquema idempotentes: se ejecutan al arrancar y no tocan datos existentes. */
export async function ensureSchema() {
  await ensureBaseTables();
  // Sesiones revocables: sube al cambiar clave/PIN o inactivar; los tokens con otra versión dejan de servir
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0`);
  // Documento de identidad del administrador de cada tienda (se guarda en la base: el disco de Render es efímero)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_documents (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     UUID NOT NULL,
      portfolio_id UUID,
      file_name   TEXT NOT NULL,
      mime_type   TEXT NOT NULL,
      size_bytes  INTEGER NOT NULL,
      data        BYTEA NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS admin_documents_user_idx ON admin_documents (user_id)`);
  // Constancia de la autorización del titular (Ley 1581 de 2012): fecha y versión de la política aceptada
  await pool.query(`ALTER TABLE admin_documents ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE admin_documents ADD COLUMN IF NOT EXISTS consent_version TEXT`);
  // Foto del producto (URL en media.tuliveshop.com)
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url TEXT`);
  // Productos agregados DESPUÉS del primer abono: confirmed=false hasta que el cliente los confirme (mientras tanto puede quitarlos).
  // Las filas existentes quedan confirmed=true (bloqueadas como hoy).
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS confirmed BOOLEAN NOT NULL DEFAULT TRUE`);
  // Tienda oculta para los clientes (la maneja el superadministrador)
  await pool.query(`ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE`);
  // Estilo visual por defecto de la tienda (si el admin no eligió uno en Configuración → Diseño).
  // Las tiendas que ya existían conservan el cristal líquido; las nuevas nacen con botones planos.
  await pool.query(`ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS ui_style TEXT NOT NULL DEFAULT 'glass'`);
  await pool.query(`ALTER TABLE portfolios ALTER COLUMN ui_style SET DEFAULT 'flat'`);
  // Plan de la suscripción (lo maneja el superadministrador): región de precio, oferta de lanzamiento
  // (primeros 100 clientes por región, 6 meses) y fecha de inicio del plan.
  await pool.query(`ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS plan_region TEXT NOT NULL DEFAULT 'co'`);
  await pool.query(`ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS launch_offer BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE portfolios ADD COLUMN IF NOT EXISTS plan_started_at DATE`);
  // Reservas de productos agotados (cola de solicitudes de los clientes)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS reservations (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      portfolio_id UUID NOT NULL,
      client_id    UUID NOT NULL,
      product_id   UUID,
      kit_id       UUID,
      quantity     INTEGER NOT NULL DEFAULT 1,
      status       TEXT NOT NULL DEFAULT 'pending',
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_at  TIMESTAMPTZ
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS reservations_portfolio_idx ON reservations (portfolio_id, status)`);
  // Finanzas: gastos (operativos, mensuales generales, etc.) y plantillas de gastos fijos que se registran solos
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      portfolio_id   UUID NOT NULL,
      expense_date   DATE NOT NULL,
      concept        TEXT NOT NULL,
      category       TEXT NOT NULL DEFAULT 'Otros',
      amount         NUMERIC(14,2) NOT NULL,
      payment_method TEXT,
      note           TEXT,
      recurring_id   UUID,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS expenses_portfolio_date_idx ON expenses (portfolio_id, expense_date)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS expense_recurring (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      portfolio_id UUID NOT NULL,
      concept      TEXT NOT NULL,
      category     TEXT NOT NULL DEFAULT 'Otros',
      amount       NUMERIC(14,2) NOT NULL,
      frequency    TEXT NOT NULL DEFAULT 'monthly',
      start_date   DATE NOT NULL,
      next_due     DATE NOT NULL,
      active       BOOLEAN NOT NULL DEFAULT TRUE,
      note         TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS expense_recurring_pf_idx ON expense_recurring (portfolio_id, active, next_due)`);
  // Tipo de entrega (diezmo / ofrenda / donación) en la tabla de donaciones existente
  await pool.query(`DO $$ BEGIN IF to_regclass('donations') IS NOT NULL THEN ALTER TABLE donations ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'donacion'; END IF; END $$`);
  // Recuperación de acceso por enlace de un solo uso (solo se guarda el hash del token)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      kind       TEXT NOT NULL,
      target     TEXT NOT NULL,
      user_ids   UUID[] NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      ip         TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS password_resets_target_idx ON password_resets (kind, target, created_at)`);
  await pool.query(`DELETE FROM password_resets WHERE created_at < NOW() - INTERVAL '7 days'`);
  // Invitaciones de activación de cuenta de cliente (la tienda envía el enlace por WhatsApp; solo se guarda el hash)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_invites (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id    UUID NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS client_invites_user_idx ON client_invites (user_id)`);
  await pool.query(`DELETE FROM client_invites WHERE created_at < NOW() - INTERVAL '30 days'`);
  // Código para el live: 6 caracteres alfanuméricos (3 letras + 3 dígitos, sin 0/O/1/I/L), único por tienda.
  // Se asigna solo en cualquier INSERT de productos (trigger) y se rellena para los productos existentes.
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS live_code TEXT`);
  await pool.query(`
    CREATE OR REPLACE FUNCTION gen_live_code(pf UUID) RETURNS TEXT AS $f$
    DECLARE l TEXT := 'ABCDEFGHJKMNPQRSTUVWXYZ'; d TEXT := '23456789'; c TEXT; i INT;
    BEGIN
      LOOP
        c := '';
        FOR i IN 1..3 LOOP c := c || substr(l, 1 + floor(random() * length(l))::int, 1); END LOOP;
        FOR i IN 1..3 LOOP c := c || substr(d, 1 + floor(random() * length(d))::int, 1); END LOOP;
        IF NOT EXISTS (SELECT 1 FROM products WHERE portfolio_id = pf AND live_code = c) THEN RETURN c; END IF;
      END LOOP;
    END $f$ LANGUAGE plpgsql`);
  await pool.query(`
    CREATE OR REPLACE FUNCTION products_set_live_code() RETURNS trigger AS $f$
    BEGIN
      IF NEW.live_code IS NULL OR NEW.live_code = '' THEN NEW.live_code := gen_live_code(NEW.portfolio_id); END IF;
      RETURN NEW;
    END $f$ LANGUAGE plpgsql`);
  await pool.query(`DROP TRIGGER IF EXISTS products_live_code_trg ON products`);
  await pool.query(`CREATE TRIGGER products_live_code_trg BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION products_set_live_code()`);
  await pool.query(`DO $b$ DECLARE r RECORD; BEGIN
    FOR r IN SELECT id, portfolio_id FROM products WHERE live_code IS NULL OR live_code = '' LOOP
      UPDATE products SET live_code = gen_live_code(r.portfolio_id) WHERE id = r.id;
    END LOOP; END $b$`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS products_live_code_uq ON products (portfolio_id, live_code)`);
  // Números de pedido únicos por tienda. Si la base ya tiene números repetidos, el índice no se puede crear:
  // se avisa (con cuántos hay) y el servidor sigue; la numeración nueva ya no repite (withOrderNumber).
  try {
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS orders_number_uq ON orders (portfolio_id, order_number)`);
  } catch (e: any) {
    const { rows: [d] } = await pool.query(`SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM orders GROUP BY portfolio_id, order_number HAVING COUNT(*) > 1) x`);
    console.error(`⚠ Hay ${d?.n ?? '?'} números de pedido repetidos: no se creó el índice único (${e.message}). Corrígelos y reinicia.`);
  }
  // Descuentos / notas crédito sobre un pedido. NO son abonos: bajan el total del pedido (y las ventas),
  // no cuentan como dinero cobrado. amount = valor en pesos; percent = % sobre el subtotal si se dio así.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_discounts (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      portfolio_id  UUID NOT NULL,
      order_id      UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      percent       NUMERIC(5,2) CHECK (percent IS NULL OR (percent > 0 AND percent <= 100)),
      note          TEXT,
      discount_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'America/Bogota')::date),
      created_by    UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS order_discounts_order_idx ON order_discounts (order_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS order_discounts_pf_date_idx ON order_discounts (portfolio_id, discount_date)`);
  // Fechas automáticas en hora de Colombia: con CURRENT_DATE (UTC en Neon) lo registrado entre las
  // 7 p. m. y la medianoche (la hora de los lives) quedaba con la fecha del día siguiente.
  for (const [t, c] of [['payments', 'payment_date'], ['goal_payments', 'payment_date'], ['donations', 'donation_date'], ['order_discounts', 'discount_date']]) {
    await pool.query(`ALTER TABLE ${t} ALTER COLUMN ${c} SET DEFAULT ((NOW() AT TIME ZONE 'America/Bogota')::date)`);
  }
  // Total NETO de cada pedido (productos − descuentos). Todos los cálculos de total/saldo usan esta vista.
  await pool.query(`
    CREATE OR REPLACE VIEW order_net_totals AS
    SELECT o.id AS order_id,
           COALESCE(i.subtotal, 0) AS subtotal,
           COALESCE(d.discount, 0) AS discount,
           GREATEST(0, COALESCE(i.subtotal, 0) - COALESCE(d.discount, 0)) AS total,
           COALESCE(i.units, 0) AS units
      FROM orders o
      LEFT JOIN (SELECT order_id, SUM(price * quantity) AS subtotal, SUM(quantity) AS units FROM order_items GROUP BY order_id) i ON i.order_id = o.id
      LEFT JOIN (SELECT order_id, SUM(amount) AS discount FROM order_discounts GROUP BY order_id) d ON d.order_id = o.id`);
  // Vencimiento global de bolsitas en borrador (barrido cada minuto en index.ts)
  await pool.query(`CREATE INDEX IF NOT EXISTS orders_draft_expiry_idx ON orders (expires_at) WHERE status = 'draft'`);
  // Búsqueda de referencias de transacción repetidas (mismo criterio que normRef en services/payments.ts)
  await pool.query(`CREATE INDEX IF NOT EXISTS payments_reference_idx ON payments (portfolio_id, (regexp_replace(lower(coalesce(reference, '')), '[^0-9a-z]', '', 'g')))`);
}
