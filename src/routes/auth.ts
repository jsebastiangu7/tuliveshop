import { Router } from 'express';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import { pool } from '../db.js';
import { validate } from '../middleware/validate.js';
import { adminLoginSchema, clientLoginSchema, clientRegisterSchema } from '../validations/auth.js';
import { createHash, randomBytes } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { cleanText } from '../utils/text.js';
import { signSession, verifySession, revokeSessions, forgetSessions, tokenOf } from '../middleware/auth.js';

const router = Router();

const sign = (u: any) => signSession(u);

/** TLS implícito: SMTP_SECURE=true/false manda; si no está definida, se mantiene lo de antes (todo menos 587). */
export function smtpSecure(env: NodeJS.ProcessEnv = process.env) {
  const v = (env.SMTP_SECURE || '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return (Number(env.SMTP_PORT) || 465) !== 587;
}

function mailer() {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  return nodemailer.createTransport({
    host: SMTP_HOST, port: Number(SMTP_PORT) || 465,
    secure: smtpSecure(), auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
}

async function sendMail(to: string, subject: string, html: string) {
  const t = mailer();
  if (!t) throw new Error('El envío de correo no está configurado (SMTP). Define SMTP_HOST/SMTP_USER/SMTP_PASS en Render.');
  await t.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, html });
}

/** Sesión vigente (firma, vencimiento, usuario activo y no revocada) o error 'No autenticado'. */
const authUser = async (req: any) => {
  const s = await verifySession(tokenOf(req));
  if (!s) throw new Error('No autenticado');
  return s;
};

/* ── Admin: login ── */
router.post('/admin/login', validate(adminLoginSchema), async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body;
    const { rows: [user] } = await pool.query(
      `SELECT * FROM users WHERE LOWER(email)=$1 AND role IN ('admin','super_admin') AND status='Activo'`,
      [String(email).toLowerCase().trim()]);
    
    if (!user || !(await bcrypt.compare(password, user.password_hash)))
      return res.status(401).json({ error: 'Credenciales inválidas' });
    
    let portfolio = null;
    if (user.portfolio_id) {
      const { rows: [pf] } = await pool.query(`SELECT id,name,slug FROM portfolios WHERE id=$1`, [user.portfolio_id]);
      portfolio = pf;
    }
    
    const token = sign(user);
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });

    res.json({
      token,
      user: { id: user.id, role: user.role, name: user.name, email: user.email },
      portfolio,
      must_change_password: !!user.must_change_password
    });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Admin: cambiar contraseña ──
   Cierra TODAS las sesiones anteriores (otro equipo, un token robado) y entrega un token nuevo para esta. */
router.post('/admin/change-password', async (req: Request, res: Response) => {
  let u: any;
  try { u = await authUser(req); } catch { return res.status(401).json({ error: 'No autenticado' }); }
  try {
    const np = String(req.body.new_password || '');
    if (np.length < 8) return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
    // Se exige la contraseña actual (una sesión robada no puede cambiarla y dejar fuera al dueño),
    // salvo en el cambio obligatorio del primer ingreso.
    const { rows: [cur] } = await pool.query(`SELECT password_hash, must_change_password FROM users WHERE id=$1`, [u.id]);
    if (!cur) return res.status(401).json({ error: 'No autenticado' });
    if (!cur.must_change_password && !(await bcrypt.compare(String(req.body.current_password || ''), cur.password_hash || '')))
      return res.status(400).json({ error: 'La contraseña actual no es correcta' });
    const { rows: [me] } = await pool.query(
      `UPDATE users SET password_hash=$2, must_change_password=FALSE, token_version = token_version + 1
        WHERE id=$1 RETURNING id, role, portfolio_id, token_version`,
      [u.id, await bcrypt.hash(np, 10)]);
    if (!me) return res.status(401).json({ error: 'No autenticado' });
    forgetSessions([me.id]);
    const token = sign(me);
    res.cookie('token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', maxAge: 7 * 24 * 60 * 60 * 1000 });
    res.json({ ok: true, token });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ═══════════ Recuperación de acceso por enlace de un solo uso ═══════════
   - La contraseña/PIN actual NO se toca hasta que el dueño abre el enlace y crea uno nuevo
     (así nadie puede bloquear una cuenta ajena solo conociendo su correo).
   - El token se guarda solo como hash, vence a los 30 min y se puede usar una sola vez.
   - Máximo 3 solicitudes por hora por destino (correo/WhatsApp) y 6 por hora por IP.          */
const RESET_MINUTES = 30;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const appUrl = () => (process.env.APP_URL || 'https://app.tuliveshop.com').replace(/\/+$/, '');   // fijo: no se confía en el header Host
const resetIpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 6, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes de recuperación. Intenta de nuevo en una hora.' },
});
const OK_RESET = { ok: true, message: 'Si los datos coinciden, enviaremos un enlace a tu correo. Vence en 30 minutos; revisa también el spam.' };

/** Crea el token y envía el enlace. Devuelve false si el destino superó el límite por hora. */
async function sendResetLink(kind: 'admin' | 'client', target: string, userIds: string[], to: string, ip: string, subject: string, intro: string) {
  const { rows: [c] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM password_resets WHERE kind=$1 AND target=$2 AND created_at > NOW() - INTERVAL '1 hour'`, [kind, target]);
  if (c.n >= 3) return false;
  const token = randomBytes(32).toString('base64url');
  const { rows: [row] } = await pool.query(
    `INSERT INTO password_resets (kind, target, user_ids, token_hash, expires_at, ip) VALUES ($1,$2,$3,$4, NOW() + ($5 || ' minutes')::interval, $6) RETURNING id`,
    [kind, target, userIds, sha(token), String(RESET_MINUTES), ip]);
  const link = `${appUrl()}/reset.html?k=${kind}&t=${token}`;
  try {
    await sendMail(to, subject,
      `<p>${intro}</p><p><a href="${link}" style="display:inline-block;padding:12px 20px;background:#1F5FE0;color:#fff;border-radius:10px;text-decoration:none;font-weight:700">Crear nueva clave</a></p>` +
      `<p>Si el botón no abre, copia este enlace en tu navegador:<br>${link}</p>` +
      `<p>El enlace vence en ${RESET_MINUTES} minutos y solo sirve una vez. Si no lo pediste tú, ignora este mensaje: tu clave actual sigue funcionando.</p>`);
  } catch (e) {
    await pool.query(`DELETE FROM password_resets WHERE id=$1`, [row.id]).catch(() => {});
    throw e;
  }
  return true;
}

/* ── Admin: olvidé contraseña ── */
router.post('/admin/forgot-password', resetIpLimiter, async (req: Request, res: Response) => {
  try {
    if (!mailer()) {   // error de configuración: no depende del usuario, así que no revela nada
      console.error('[forgot-password] SMTP sin configurar (SMTP_HOST/SMTP_USER/SMTP_PASS)');
      return res.status(503).json({ error: 'El envío de correos no está disponible en este momento. Contacta a soporte.' });
    }
    const email = String(req.body.email || '').toLowerCase().trim();
    if (!email) return res.json(OK_RESET);
    const { rows: [user] } = await pool.query(
      `SELECT id, email FROM users WHERE LOWER(email)=$1 AND role IN ('admin','super_admin') AND COALESCE(status,'Activo')='Activo' LIMIT 1`, [email]);
    if (user) {
      try {
        await sendResetLink('admin', email, [user.id], user.email, req.ip || '', 'Tu Live Shop · Restablecer contraseña',
          'Recibimos una solicitud para restablecer la contraseña de tu panel de Tu Live Shop.');
      } catch (e: any) { console.error('[forgot-password] no se pudo enviar el correo:', e.message); }
    }
    res.json(OK_RESET);
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'No se pudo procesar la solicitud' }); }
});

/* ── Enlace: validar (la página muestra "vencido" antes de pedir la clave nueva) ── */
router.get('/reset/check', async (req: Request, res: Response) => {
  try {
    const { rows: [r] } = await pool.query(
      `SELECT kind FROM password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at > NOW()`, [sha(String(req.query.t || ''))]);
    if (!r || (req.query.k && r.kind !== req.query.k)) return res.status(400).json({ error: 'Este enlace no es válido o ya venció. Pide uno nuevo.' });
    res.json({ ok: true, kind: r.kind });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Enlace: fijar la clave nueva (admin) o el PIN nuevo (cliente) ── */
router.post('/reset/confirm', async (req: Request, res: Response) => {
  try {
    const secret = String(req.body.secret || '');
    const { rows: [peek] } = await pool.query(
      `SELECT kind FROM password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at > NOW()`, [sha(String(req.body.token || ''))]);
    if (!peek) return res.status(400).json({ error: 'Este enlace no es válido o ya venció. Pide uno nuevo.' });
    if (peek.kind === 'admin') {
      if (secret.length < 8) return res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres' });
    } else {
      if (!/^\d{6,8}$/.test(secret)) return res.status(400).json({ error: 'El PIN debe tener de 6 a 8 dígitos (solo números)' });
      if (weakPin(secret)) return res.status(400).json({ error: 'Ese PIN es muy fácil de adivinar. Elige otro (evita 123456 o 111111).' });
    }
    // Se consume el token de forma atómica: si dos personas lo envían a la vez, solo una gana
    const { rows: [r] } = await pool.query(
      `UPDATE password_resets SET used_at=NOW() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > NOW() RETURNING kind, target, user_ids`, [sha(String(req.body.token || ''))]);
    if (!r) return res.status(400).json({ error: 'Este enlace no es válido o ya venció. Pide uno nuevo.' });
    const hash = await bcrypt.hash(secret, 10);
    if (r.kind === 'admin') await pool.query(`UPDATE users SET password_hash=$2, must_change_password=FALSE WHERE id = ANY($1)`, [r.user_ids, hash]);
    else await pool.query(`UPDATE users SET pin_hash=$2, must_change_pin=FALSE WHERE id = ANY($1)`, [r.user_ids, hash]);
    await revokeSessions(r.user_ids);   // quien tenía la sesión abierta (p. ej. quien robó la clave) queda fuera
    await pool.query(`UPDATE password_resets SET used_at=NOW() WHERE kind=$1 AND target=$2 AND used_at IS NULL`, [r.kind, r.target]);   // invalida otros enlaces pendientes
    res.json({ ok: true, kind: r.kind });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ═══════════════ CLIENTES ═══════════════
   Un cliente se identifica por su WhatsApp. Si está en varias tiendas, hay una fila en `users`
   por tienda (así pedidos, abonos y logística de cada tienda siguen separados).        */

const COOKIE_OPTS = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' as const, maxAge: 30 * 24 * 60 * 60 * 1000 };
const digits = (v: any) => String(v ?? '').replace(/\D/g, '');
const PIN_DEFAULT = '1234'; // PIN heredado de la versión anterior: YA NO permite ingresar (solo se usa para detectar cuentas sin activar)

/** Datos del cliente que ve el navegador */
const clientView = (u: any, mustChange = false) => ({
  id: u.id, role: 'client', name: u.name, whatsapp: u.whatsapp, city: u.city, address: u.address, email: u.email,
  must_change_pin: mustChange || !!u.must_change_pin,
});

/** PIN demasiado fácil: repetido (111111) o secuencia (123456 / 654321) */
const weakPin = (p: string) => /^(\d)\1+$/.test(p) || '01234567890'.includes(p) || '09876543210'.includes(p);

/* ── Cliente: tiendas disponibles para darse de alta ── */
router.get('/client/portfolios', async (_req: Request, res: Response) => {
  try {
    const { rows } = await pool.query(`SELECT name, slug FROM portfolios WHERE NOT hidden ORDER BY name`);
    res.json(rows);
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Cliente: login ──
   WhatsApp + PIN, sin elegir tienda: se entra a todas las tiendas donde ese WhatsApp ya tiene cuenta
   con ese PIN. Si la cuenta existe pero nunca fue activada, no hay PIN inicial: la tienda envía por WhatsApp
   un enlace de activación (ver /activate). */
router.post('/client/login', validate(clientLoginSchema), async (req: Request, res: Response) => {
  try {
    const { whatsapp, pin, portfolio_slug } = req.body;
    const tel = digits(whatsapp);
    const { rows } = await pool.query(
      `SELECT u.*, p.slug AS p_slug, p.name AS p_name, p.hidden AS p_hidden FROM users u JOIN portfolios p ON p.id = u.portfolio_id
       WHERE u.whatsapp=$1 AND u.role='client' AND u.status='Activo' ORDER BY p.name`, [tel]);

    const matches: any[] = [];
    let pending = false;   // hay cuenta, pero aún sin activar
    for (const u of rows) {
      // Sin PIN, o con el PIN inicial 1234 de la versión anterior: la cuenta NO está activada.
      // Ya no se entra con 1234: la tienda envía un enlace de activación por WhatsApp.
      if (!u.pin_hash || (u.must_change_pin && await bcrypt.compare('1234', u.pin_hash))) { pending = true; continue; }
      if (await bcrypt.compare(String(pin), u.pin_hash)) matches.push(u);
    }
    if (!matches.length) {
      if (pending && rows.every((u: any) => !u.pin_hash || u.must_change_pin)) {
        return res.status(401).json({ code: 'NOT_ACTIVATED', error: 'Tu cuenta aún no está activada. Pídele a tu tienda tu enlace de activación por WhatsApp.' });
      }
      return res.status(401).json({ error: 'WhatsApp o PIN incorrectos' });
    }
    // Tiendas ocultas: no se entra a ellas. Solo se avisa después de verificar el PIN (no revela cuentas a extraños)
    const visible = matches.filter(u => !u.p_hidden);
    if (!visible.length) return res.status(403).json({ error: 'Tu tienda no está disponible por ahora. Comunícate con la tienda.' });
    matches.splice(0, matches.length, ...visible);

    const stores = matches.map(u => ({ slug: u.p_slug, name: u.p_name, token: sign(u), user: clientView(u) }));
    const primary = (portfolio_slug && stores.find(s => s.slug === portfolio_slug)) || stores[0];
    res.cookie('token', primary.token, COOKIE_OPTS);
    res.json({
      token: primary.token,
      user: primary.user,
      portfolio: { id: matches[stores.indexOf(primary)].portfolio_id, slug: primary.slug, name: primary.name },
      must_change_pin: !!primary.user.must_change_pin,
      stores,
    });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Cliente: registro ──
   Datos personales + correo + PIN de 6 a 8 dígitos + una o varias tiendas.
   Si el WhatsApp ya existe en cualquier tienda NO se crea de nuevo (evita robar cuentas): debe iniciar
   sesión (PIN inicial 1234 si nunca ha ingresado) o usar "Olvidé mi PIN". */
router.post('/client/register', validate(clientRegisterSchema), async (req: Request, res: Response) => {
  const db = await pool.connect();
  try {
    const { whatsapp, email, pin } = req.body;
    const name = cleanText(req.body.name, 100), city = cleanText(req.body.city, 100), address = cleanText(req.body.address, 300);
    if (name.length < 2) return res.status(400).json({ error: 'Escribe tu nombre completo' });
    const slugs: string[] = [...new Set<string>(req.body.portfolios?.length ? req.body.portfolios : [req.body.portfolio_slug])];
    const tel = digits(whatsapp);
    if (tel.length < 8) return res.status(400).json({ error: 'WhatsApp inválido' });
    if (weakPin(String(pin))) return res.status(400).json({ error: 'Ese PIN es muy fácil de adivinar. Elige otro (evita 123456 o 111111).' });

    const { rows: stores } = await db.query(`SELECT id, slug, name FROM portfolios WHERE NOT hidden AND slug = ANY($1)`, [slugs]);
    if (stores.length !== slugs.length) return res.status(404).json({ error: 'Alguna de las tiendas elegidas no existe' });

    const { rows: [dup] } = await db.query(`SELECT 1 AS x FROM users WHERE whatsapp=$1 AND role='client' LIMIT 1`, [tel]);
    if (dup) return res.status(409).json({ error: 'Este WhatsApp ya tiene cuenta. Inicia sesión. Si aún no la has activado, pídele a tu tienda tu enlace de activación; si olvidaste tu PIN, usa «¿Olvidaste tu PIN?».' });

    const pinHash = await bcrypt.hash(String(pin), 10);
    const em = String(email).toLowerCase().trim();
    await db.query('BEGIN');
    const created: any[] = [];
    for (const st of stores) {
      const { rows: [u] } = await db.query(
        `INSERT INTO users (portfolio_id, role, whatsapp, pin_hash, name, city, address, email, status)
         VALUES ($1,'client',$2,$3,$4,$5,$6,$7,'Activo')
         RETURNING id,name,whatsapp,city,address,email,role,portfolio_id`,
        [st.id, tel, pinHash, name, city || null, address || null, em]);
      created.push({ st, u });
    }
    await db.query('COMMIT');

    // Se mantiene el orden en que el cliente eligió las tiendas
    created.sort((a, b) => slugs.indexOf(a.st.slug) - slugs.indexOf(b.st.slug));
    const list = created.map(({ st, u }) => ({ slug: st.slug, name: st.name, token: sign(u), user: clientView(u) }));
    const first = list[0]!, firstStore = created[0]!.st;
    res.cookie('token', first.token, COOKIE_OPTS);
    res.json({
      token: first.token, user: first.user,
      portfolio: { id: firstStore.id, slug: first.slug, name: first.name },
      stores: list,
    });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* sin transacción abierta */ }
    if (e.code === '23505') {
      // Restricción única en la base de datos (p. ej. WhatsApp o correo únicos a nivel global)
      console.error('Registro: restricción única violada →', e.constraint, e.detail);
      return res.status(409).json({ error: 'No se pudo crear la cuenta porque el WhatsApp o el correo ya existen en el sistema.' });
    }
    console.error(e);
    res.status(500).json({ error: 'Error del servidor' });
  } finally { db.release(); }
});

/* ── Cliente: activar cuenta con el enlace que le envía su tienda por WhatsApp ──
   El enlace prueba que el WhatsApp es suyo. Al activar: crea su PIN, deja su correo (para recuperar acceso)
   y puede corregir sus datos. Se actualiza la MISMA cuenta (pedidos y abonos se conservan). */
router.get('/activate/check', async (req: Request, res: Response) => {
  try {
    const { rows: [r] } = await pool.query(
      `SELECT u.name, u.whatsapp, u.email, u.city, u.address, p.name AS store
         FROM client_invites i JOIN users u ON u.id=i.user_id JOIN portfolios p ON p.id=u.portfolio_id
        WHERE i.token_hash=$1 AND i.used_at IS NULL AND i.expires_at > NOW()`, [sha(String(req.query.t || ''))]);
    if (!r) return res.status(400).json({ error: 'Este enlace no es válido o ya venció. Pídele a tu tienda uno nuevo.' });
    res.json({ ok: true, name: r.name, whatsapp: r.whatsapp, email: r.email || '', city: r.city || '', address: r.address || '', store: r.store });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

router.post('/activate/confirm', async (req: Request, res: Response) => {
  const db = await pool.connect();
  try {
    const token = String(req.body.token || ''), pin = String(req.body.pin || '');
    const email = String(req.body.email || '').toLowerCase().trim();
    const name = cleanText(req.body.name, 120), city = cleanText(req.body.city, 80), address = cleanText(req.body.address, 200);
    if (!/^\d{6,8}$/.test(pin)) return res.status(400).json({ error: 'El PIN debe tener de 6 a 8 dígitos (solo números)' });
    if (weakPin(pin)) return res.status(400).json({ error: 'Ese PIN es muy fácil de adivinar. Elige otro (evita 123456 o 111111).' });
    if (!/^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/.test(email) || email.length > 120) return res.status(400).json({ error: 'Escribe un correo válido: lo usarás para recuperar tu acceso.' });
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
    const hash = await bcrypt.hash(pin, 10);
    await db.query('BEGIN');
    // Se consume el enlace de forma atómica (un solo uso)
    const { rows: [inv] } = await db.query(
      `UPDATE client_invites SET used_at=NOW() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > NOW() RETURNING user_id`, [sha(token)]);
    if (!inv) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Este enlace no es válido o ya venció. Pídele a tu tienda uno nuevo.' }); }
    const { rows: [me] } = await db.query(`SELECT id, whatsapp FROM users WHERE id=$1 AND role='client'`, [inv.user_id]);
    if (!me) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Cuenta no encontrada. Pídele a tu tienda un enlace nuevo.' }); }
    // PIN y correo valen para todas las tiendas donde ese WhatsApp tiene cuenta; los datos personales, para todas también
    await db.query(`UPDATE users SET pin_hash=$2, must_change_pin=FALSE, email=$3, name=$4, city=NULLIF($5,''), address=NULLIF($6,'') WHERE whatsapp=$1 AND role='client'`,
      [me.whatsapp, hash, email, name, city, address]);
    await db.query(`UPDATE client_invites SET used_at=COALESCE(used_at,NOW()) WHERE user_id IN (SELECT id FROM users WHERE whatsapp=$1 AND role='client')`, [me.whatsapp]);
    const { rows: mine } = await db.query(`SELECT id FROM users WHERE whatsapp=$1 AND role='client'`, [me.whatsapp]);
    await db.query('COMMIT');
    await revokeSessions(mine.map((x: any) => x.id));   // PIN nuevo: se cierran las sesiones anteriores
    res.json({ ok: true });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* sin transacción abierta */ }
    if (e.code === '23505') return res.status(409).json({ error: 'Ese correo ya está en uso por otra cuenta. Usa otro correo.' });
    console.error(e); res.status(500).json({ error: 'Error del servidor' });
  } finally { db.release(); }
});

/* ── Cliente: cambiar PIN (obligatorio en el primer ingreso): 6 a 8 dígitos ── */
router.post('/client/change-pin', async (req: Request, res: Response) => {
  let u: any;
  try { u = await authUser(req); } catch (e: any) { return res.status(401).json({ error: 'No autenticado' }); }
  try {
    if (u.role !== 'client') return res.status(403).json({ error: 'Solo para clientes' });
    const np = String(req.body.new_pin || '');
    if (!/^\d{6,8}$/.test(np)) return res.status(400).json({ error: 'El PIN debe tener de 6 a 8 dígitos (solo números)' });
    if (weakPin(np)) return res.status(400).json({ error: 'Ese PIN es muy fácil de adivinar. Elige otro (evita 123456 o 111111).' });

    const hash = await bcrypt.hash(np, 10);
    const { rows: [me] } = await pool.query(`UPDATE users SET pin_hash=$2, must_change_pin=FALSE WHERE id=$1 RETURNING whatsapp`, [u.id, hash]);

    // Sus otras tiendas que SIGUEN con el PIN inicial 1234 reciben el mismo PIN nuevo (para no pedirle
    // cambiarlo tienda por tienda). Nunca se tocan las que ya tienen un PIN propio o temporal.
    const updated: string[] = [u.id];
    if (me?.whatsapp) {
      const { rows: sibs } = await pool.query(
        `SELECT id, pin_hash FROM users WHERE whatsapp=$1 AND role='client' AND id<>$2 AND must_change_pin=TRUE AND pin_hash IS NOT NULL`,
        [me.whatsapp, u.id]);
      for (const s of sibs) {
        if (await bcrypt.compare(PIN_DEFAULT, s.pin_hash)) {
          await pool.query(`UPDATE users SET pin_hash=$2, must_change_pin=FALSE WHERE id=$1`, [s.id, hash]);
          updated.push(s.id);
        }
      }
    }
    // PIN nuevo: se cierran las sesiones anteriores de esas cuentas y se entregan tokens nuevos para este equipo
    await revokeSessions(updated);
    const { rows: fresh } = await pool.query(`SELECT id, role, portfolio_id, token_version FROM users WHERE id = ANY($1::uuid[])`, [updated]);
    const tokens: Record<string, string> = {};
    fresh.forEach((f: any) => { tokens[f.id] = sign(f); });
    if (tokens[u.id]) res.cookie('token', tokens[u.id], COOKIE_OPTS);
    res.json({ ok: true, updated, token: tokens[u.id], tokens });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Cliente con sesión: ver y actualizar sus datos ──
   Se actualizan en TODAS las tiendas donde ese WhatsApp tiene cuenta, para que cada tienda tenga el dato vigente.
   El WhatsApp no se edita aquí: es su llave de ingreso y de todas sus tiendas. */
router.get('/client/me', async (req: Request, res: Response) => {
  let u: any;
  try { u = await authUser(req); } catch { return res.status(401).json({ error: 'No autenticado' }); }
  try {
    if (u.role !== 'client') return res.status(403).json({ error: 'Solo para clientes' });
    const { rows: [me] } = await pool.query(`SELECT name, whatsapp, email, city, address FROM users WHERE id=$1 AND role='client'`, [u.id]);
    if (!me) return res.status(404).json({ error: 'Cuenta no encontrada' });
    res.json(me);
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

router.put('/client/me', async (req: Request, res: Response) => {
  let u: any;
  try { u = await authUser(req); } catch { return res.status(401).json({ error: 'No autenticado' }); }
  try {
    if (u.role !== 'client') return res.status(403).json({ error: 'Solo para clientes' });
    const name = cleanText(req.body.name, 101);
    const email = String(req.body.email ?? '').trim().toLowerCase();
    const city = cleanText(req.body.city, 101);
    const address = cleanText(req.body.address, 301);
    if (name.length < 2 || name.length > 100) return res.status(400).json({ error: 'Escribe tu nombre completo' });
    if (email && (!/^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]{2,}$/.test(email) || email.length > 120)) return res.status(400).json({ error: 'Correo electrónico inválido' });
    if (city.length > 100 || address.length > 300) return res.status(400).json({ error: 'Ciudad o dirección demasiado largas' });
    const { rows: [me] } = await pool.query(`SELECT whatsapp FROM users WHERE id=$1 AND role='client'`, [u.id]);
    if (!me) return res.status(404).json({ error: 'Cuenta no encontrada' });
    const { rows } = await pool.query(
      `UPDATE users SET name=$2, email=COALESCE(NULLIF($3,''), email), city=NULLIF($4,''), address=NULLIF($5,'')
       WHERE role='client' AND whatsapp=$1 RETURNING id, name, whatsapp, email, city, address, portfolio_id`,
      [me.whatsapp, name, email, city, address]);
    const mine = rows.find((r: any) => r.id === u.id) || rows[0];
    res.json({ ok: true, stores_updated: rows.length, user: { id: mine.id, role: 'client', name: mine.name, whatsapp: mine.whatsapp, email: mine.email, city: mine.city, address: mine.address } });
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

/* ── Cliente con sesión: darse de alta en otras tiendas ──
   Copia sus datos y su PIN actual a una fila nueva por tienda. Devuelve solo las tiendas agregadas. */
router.post('/client/add-stores', async (req: Request, res: Response) => {
  let u: any;
  try { u = await authUser(req); } catch { return res.status(401).json({ error: 'No autenticado' }); }
  const db = await pool.connect();
  try {
    if (u.role !== 'client') return res.status(403).json({ error: 'Solo para clientes' });
    const slugs: string[] = [...new Set<string>(Array.isArray(req.body.portfolios) ? req.body.portfolios.map(String) : [])].slice(0, 30);
    if (!slugs.length) return res.status(400).json({ error: 'Selecciona al menos una tienda' });

    const { rows: [me] } = await db.query(`SELECT * FROM users WHERE id=$1 AND role='client'`, [u.id]);
    if (!me) return res.status(404).json({ error: 'Cuenta no encontrada' });
    const { rows: stores } = await db.query(`SELECT id, slug, name FROM portfolios WHERE NOT hidden AND slug = ANY($1)`, [slugs]);
    if (stores.length !== slugs.length) return res.status(404).json({ error: 'Alguna de las tiendas elegidas no existe' });

    await db.query('BEGIN');
    const added: any[] = [];
    for (const st of stores) {
      const { rows: [ex] } = await db.query(`SELECT 1 AS x FROM users WHERE whatsapp=$1 AND role='client' AND portfolio_id=$2`, [me.whatsapp, st.id]);
      if (ex) continue; // ya está inscrito en esa tienda
      const { rows: [n] } = await db.query(
        `INSERT INTO users (portfolio_id, role, whatsapp, pin_hash, name, city, address, email, status, must_change_pin)
         VALUES ($1,'client',$2,$3,$4,$5,$6,$7,'Activo',$8)
         RETURNING id,name,whatsapp,city,address,email,role,portfolio_id,must_change_pin`,
        [st.id, me.whatsapp, me.pin_hash, me.name, me.city, me.address, me.email, !!me.must_change_pin]);
      added.push({ slug: st.slug, name: st.name, token: sign(n), user: clientView(n) });
    }
    await db.query('COMMIT');
    res.json({ added });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* sin transacción abierta */ }
    console.error(e); res.status(500).json({ error: 'Error del servidor' });
  } finally { db.release(); }
});

/* ── Cliente: olvidé mi PIN ──
   WhatsApp + correo registrado → enlace al correo del dueño para crear un PIN nuevo (todas sus tiendas con ese correo).
   El PIN actual sigue funcionando hasta que se use el enlace. */
router.post('/client/forgot-pin', resetIpLimiter, async (req: Request, res: Response) => {
  try {
    if (!mailer()) {
      console.error('[forgot-pin] SMTP sin configurar (SMTP_HOST/SMTP_USER/SMTP_PASS)');
      return res.status(503).json({ error: 'El envío de correos no está disponible en este momento. Comunícate con tu tienda.' });
    }
    const tel = digits(req.body.whatsapp);
    const em = String(req.body.email || '').toLowerCase().trim();
    if (tel.length < 8 || !em) return res.json(OK_RESET);
    const { rows } = await pool.query(
      `SELECT id, email FROM users WHERE whatsapp=$1 AND role='client' AND status='Activo' AND LOWER(email)=$2`, [tel, em]);
    if (rows.length) {
      try {
        await sendResetLink('client', tel, rows.map((r: any) => r.id), rows[0].email, req.ip || '', 'Tu Live Shop · Crear nuevo PIN',
          'Recibimos una solicitud para crear un nuevo PIN de tu cuenta de cliente en Tu Live Shop.');
      } catch (e: any) { console.error('[forgot-pin] no se pudo enviar el correo:', e.message); }
    }
    res.json(OK_RESET);
  } catch (e: any) { console.error(e); res.status(500).json({ error: 'No se pudo procesar la solicitud. Intenta más tarde.' }); }
});

/* ── Cerrar sesión: borra la cookie (el JS no puede, es httpOnly) ── */
router.post('/logout', (_req: Request, res: Response) => {
  res.clearCookie('token', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' });
  res.json({ ok: true });
});

export default router;
