import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db.js';
import type { Queryable } from '../services/inventory.js';

export interface AuthRequest extends Request {
  user?: any;
}

export interface Session { id: string; role: string; portfolio_id: string | null; tv: number }

/**
 * Sesiones revocables.
 * Cada usuario tiene `token_version`; el token lleva esa versión en `tv`. Al cambiar la contraseña o el PIN,
 * restablecer el acceso o inactivar al usuario, la versión sube y TODOS sus tokens anteriores dejan de servir
 * (antes un token robado seguía vigente hasta 7 o 30 días aunque se cambiara la contraseña).
 * Los tokens emitidos antes de este cambio no traen `tv` y valen como versión 0 (nadie pierde la sesión al desplegar).
 *
 * La versión y el estado se guardan en caché 30 s para no consultar la base en cada petición. La caché vive en
 * este proceso: con un solo servidor (Render) la revocación es inmediata; con varios, tarda hasta 30 s.
 */
const CACHE_TTL = 30_000;
const cache = new Map<string, { tv: number; active: boolean; at: number }>();

export const tokenOf = (req: Request): string | null => {
  const h = req.headers.authorization;
  return (h && h.startsWith('Bearer ') ? h.slice(7) : null) || (req as any).cookies?.token || null;
};

/** Firma un token con la versión vigente del usuario (u.token_version). */
export const signSession = (u: { id: string; role: string; portfolio_id?: string | null; token_version?: number | null }) => jwt.sign(
  { id: u.id, role: u.role, portfolio_id: u.portfolio_id ?? null, tv: Number(u.token_version) || 0 },
  process.env.JWT_SECRET!,
  { expiresIn: u.role === 'client' ? '30d' : '7d' });

/** Verifica firma, vencimiento, que el usuario siga Activo y que el token no haya sido revocado. */
export async function verifySession(token: string | null | undefined): Promise<Session | null> {
  if (!token) return null;
  let d: any;
  try { d = jwt.verify(token, process.env.JWT_SECRET as string); } catch { return null; }
  if (!d?.id) return null;
  let c = cache.get(d.id);
  if (!c || Date.now() - c.at > CACHE_TTL) {
    const { rows: [u] } = await pool.query(`SELECT token_version, status FROM users WHERE id = $1::uuid`, [d.id]);
    c = { tv: u ? Number(u.token_version) || 0 : -1, active: !!u && (u.status ?? 'Activo') === 'Activo', at: Date.now() };
    cache.set(d.id, c);
  }
  const tv = Number(d.tv) || 0;
  if (!c.active || c.tv !== tv) return null;
  return { id: String(d.id), role: String(d.role), portfolio_id: d.portfolio_id ? String(d.portfolio_id) : null, tv };
}

/**
 * Invalida todos los tokens de esos usuarios. Llamar DESPUÉS del COMMIT si se usa dentro de una transacción
 * (o pasar el cliente de la transacción y volver a llamar forgetSessions tras el COMMIT).
 */
export async function revokeSessions(userIds: string[], db: Queryable = pool): Promise<void> {
  if (!userIds.length) return;
  await db.query(`UPDATE users SET token_version = token_version + 1 WHERE id = ANY($1::uuid[])`, [userIds]);
  forgetSessions(userIds);
}

/** Olvida la caché de esos usuarios (la próxima petición relee versión y estado). */
export function forgetSessions(userIds: string[]) { userIds.forEach(id => cache.delete(String(id))); }

export async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  // El header Authorization (token explícito de la sesión actual) manda sobre la cookie:
  // con varias tiendas, la cookie podría pertenecer a otra tienda o estar vencida.
  const token = tokenOf(req);
  if (!token) return res.status(401).json({ error: 'No autenticado: token no proporcionado' });
  try {
    const s = await verifySession(token);
    if (!s) return res.status(401).json({ error: 'Sesión vencida o cerrada. Ingresa de nuevo.' });
    req.user = s;
    next();
  } catch (e) { next(e); }
}

export function requireRole(...roles: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Acceso denegado: rol insuficiente' });
    }
    next();
  };
}
