import bcrypt from 'bcryptjs';
import { pool } from '../../src/db.js';

export async function createPortfolio(slug: string, opts: { name?: string; hidden?: boolean } = {}) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO portfolios (name, slug, hidden) VALUES ($1, $2, $3) RETURNING id, name, slug`,
    [opts.name ?? `Tienda ${slug}`, slug, opts.hidden ?? false]);
  return p as { id: string; name: string; slug: string };
}

export async function createAdmin(o: { email: string; password: string; role?: 'admin' | 'super_admin'; portfolioId?: string | null; status?: string; mustChange?: boolean }) {
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (portfolio_id, role, email, password_hash, name, status, must_change_password)
     VALUES ($1, $2, $3, $4, 'Admin Test', $5, $6) RETURNING id, email, password_hash`,
    [o.portfolioId ?? null, o.role ?? 'admin', o.email, await bcrypt.hash(o.password, 4), o.status ?? 'Activo', o.mustChange ?? false]);
  return u as { id: string; email: string; password_hash: string };
}

export async function createClient(o: { portfolioId: string; whatsapp: string; pin?: string | null; email?: string; status?: string; mustChangePin?: boolean; name?: string }) {
  const pinHash = o.pin == null ? null : await bcrypt.hash(o.pin, 4);
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (portfolio_id, role, whatsapp, pin_hash, name, email, status, must_change_pin)
     VALUES ($1, 'client', $2, $3, $4, $5, $6, $7) RETURNING id, pin_hash`,
    [o.portfolioId, o.whatsapp, pinHash, o.name ?? 'Cliente Test', o.email ?? null, o.status ?? 'Activo', o.mustChangePin ?? false]);
  return u as { id: string; pin_hash: string | null };
}
