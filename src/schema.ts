import { pool } from './db.js';

/** Cambios de esquema idempotentes: se ejecutan al arrancar y no tocan datos existentes. */
export async function ensureSchema() {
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
}
