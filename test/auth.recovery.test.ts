import './helpers/env.js';
import { APP_URL } from './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resetDatabase, truncateAll, pool } from './helpers/db.js';
import { startApp } from './helpers/app.js';
import { startSmtp } from './helpers/smtp.js';
import { smtpSecure } from '../src/routes/auth.js';
import { createAdmin, createClient, createPortfolio } from './helpers/factories.js';

const OK_RESET = { ok: true, message: 'Si los datos coinciden, enviaremos un enlace a tu correo. Vence en 30 minutos; revisa también el spam.' };
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const linkRe = (kind: string) => new RegExp(`${APP_URL.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/reset\\.html\\?k=${kind}&t=([A-Za-z0-9_-]{43})(?=["<\\s]|$)`, 'g');

let app: Awaited<ReturnType<typeof startApp>>;
let smtp: Awaited<ReturnType<typeof startSmtp>>;
before(async () => { await resetDatabase(); app = await startApp(); smtp = await startSmtp(); });
after(async () => { await app.close(); await smtp.close(); await pool.end(); });
beforeEach(async () => { await truncateAll(); smtp.inbox.length = 0; smtp.rejectRecipients.clear(); });

const resets = async () => (await pool.query(`SELECT * FROM password_resets ORDER BY created_at`)).rows;

/** Extrae el token del correo: el mismo enlace aparece en el botón y en el texto plano. */
function tokenFrom(html: string, kind: 'admin' | 'client') {
  const tokens = [...html.matchAll(linkRe(kind))].map(m => m[1]!);
  assert.ok(tokens.length >= 1, `no se encontró el enlace reset.html?k=${kind} en:\n${html}`);
  assert.equal(new Set(tokens).size, 1, 'todos los enlaces del correo deben llevar el mismo token');
  return tokens[0]!;
}

describe('POST /api/auth/admin/forgot-password', () => {
  it('envía el enlace por SMTP y guarda solo el hash del token', async () => {
    const pf = await createPortfolio('tienda-a');
    const admin = await createAdmin({ email: 'admin@a.test', password: 'secreta123', portfolioId: pf.id });

    const r = await app.post('/api/auth/admin/forgot-password', { email: '  ADMIN@a.test ' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, OK_RESET);

    assert.equal(smtp.inbox.length, 1);
    const mail = smtp.inbox[0]!;
    assert.deepEqual(mail.to, ['admin@a.test']);
    assert.equal(mail.from, 'no-reply@test.local');
    assert.match(mail.subject, /^Tu Live Shop · Restablecer contraseña$/);
    const token = tokenFrom(mail.html, 'admin');

    const rows = await resets();
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.kind, 'admin');
    assert.equal(row.target, 'admin@a.test');
    assert.deepEqual(row.user_ids, [admin.id]);
    assert.equal(row.token_hash, sha256(token));
    assert.equal(row.used_at, null);
    assert.equal(row.ip, '10.0.0.1');
    const minutes = (row.expires_at.getTime() - row.created_at.getTime()) / 60000;
    assert.ok(Math.abs(minutes - 30) < 1, `vence en ${minutes} min`);
    // El token en claro no aparece en ninguna columna de la base
    const { rows: [hit] } = await pool.query(`SELECT COUNT(*)::int AS n FROM password_resets r WHERE row_to_json(r)::text LIKE '%' || $1 || '%'`, [token]);
    assert.equal(hit.n, 0);

    // La contraseña actual NO cambia hasta usar el enlace
    const { rows: [u] } = await pool.query(`SELECT password_hash FROM users WHERE id=$1`, [admin.id]);
    assert.equal(u.password_hash, admin.password_hash);

    // El enlace es válido para el flujo de reset.html
    const check = await app.get(`/api/auth/reset/check?k=admin&t=${token}`);
    assert.deepEqual(check, { status: 200, body: { ok: true, kind: 'admin' } });
    assert.equal((await app.get(`/api/auth/reset/check?k=client&t=${token}`)).status, 400);
    assert.equal((await app.get(`/api/auth/reset/check?k=admin&t=${row.token_hash}`)).status, 400, 'el hash no sirve como token');
  });

  it('el enlace permite fijar una contraseña nueva una sola vez', async () => {
    await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
    await app.post('/api/auth/admin/forgot-password', { email: 'admin@a.test' });
    const token = tokenFrom(smtp.inbox[0]!.html, 'admin');

    assert.equal((await app.post('/api/auth/reset/confirm', { token, secret: 'corta' })).status, 400);
    const ok = await app.post('/api/auth/reset/confirm', { token, secret: 'nueva-clave-123' });
    assert.deepEqual(ok, { ...ok, status: 200, body: { ok: true, kind: 'admin' } });
    assert.equal((await app.post('/api/auth/reset/confirm', { token, secret: 'otra-clave-456' })).status, 400, 'un solo uso');

    assert.equal((await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'secreta123' })).status, 401);
    assert.equal((await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'nueva-clave-123' })).status, 200);
  });

  it('correo desconocido, vacío o de cliente: misma respuesta, sin correo ni fila', async () => {
    const pf = await createPortfolio('tienda-a');
    await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: '482915', email: 'cli@a.test' });
    await createAdmin({ email: 'off@a.test', password: 'secreta123', status: 'Inactivo' });
    for (const email of ['nadie@a.test', '', 'cli@a.test', 'off@a.test']) {
      const r = await app.post('/api/auth/admin/forgot-password', { email });
      assert.deepEqual({ status: r.status, body: r.body }, { status: 200, body: OK_RESET }, email);
    }
    assert.equal(smtp.inbox.length, 0);
    assert.equal((await resets()).length, 0);
  });

  it('si el SMTP rechaza el envío, borra la fila y responde igual', async () => {
    await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
    smtp.rejectRecipients.add('admin@a.test');
    const r = await app.post('/api/auth/admin/forgot-password', { email: 'admin@a.test' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, OK_RESET);
    assert.equal(smtp.inbox.length, 0);
    assert.equal((await resets()).length, 0, 'la fila del token debe borrarse si el correo no salió');
  });

  it('máximo 3 enlaces por hora para el mismo destino', async () => {
    await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
    for (let i = 0; i < 4; i++) assert.equal((await app.post('/api/auth/admin/forgot-password', { email: 'admin@a.test' })).status, 200);
    assert.equal(smtp.inbox.length, 3);
    assert.equal((await resets()).length, 3);
  });

  it('máximo 6 solicitudes por hora por IP (compartido con forgot-pin)', async () => {
    const ip = '10.9.9.9';
    for (let i = 0; i < 3; i++) assert.equal((await app.post('/api/auth/admin/forgot-password', { email: 'x@a.test' }, { ip })).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await app.post('/api/auth/client/forgot-pin', { whatsapp: '573001112233', email: 'x@a.test' }, { ip })).status, 200);
    const r = await app.post('/api/auth/admin/forgot-password', { email: 'x@a.test' }, { ip });
    assert.equal(r.status, 429);
    assert.match(r.body.error, /Demasiadas solicitudes/);
  });

  it('sin SMTP configurado → 503', async () => {
    const saved = process.env.SMTP_HOST;
    delete process.env.SMTP_HOST;
    try {
      assert.equal((await app.post('/api/auth/admin/forgot-password', { email: 'admin@a.test' })).status, 503);
      assert.equal((await app.post('/api/auth/client/forgot-pin', { whatsapp: '573001112233', email: 'c@a.test' })).status, 503);
    } finally { process.env.SMTP_HOST = saved; }
  });
});

describe('POST /api/auth/client/forgot-pin', () => {
  it('un solo correo con enlace k=client que cubre todas sus tiendas', async () => {
    const a = await createPortfolio('tienda-a');
    const b = await createPortfolio('tienda-b');
    const ua = await createClient({ portfolioId: a.id, whatsapp: '573001112233', pin: '482915', email: 'Ana@A.test' });
    const ub = await createClient({ portfolioId: b.id, whatsapp: '573001112233', pin: '482915', email: 'ana@a.test' });

    const r = await app.post('/api/auth/client/forgot-pin', { whatsapp: '+57 300 111 2233', email: 'ANA@a.test' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, OK_RESET);

    assert.equal(smtp.inbox.length, 1);
    const mail = smtp.inbox[0]!;
    assert.equal(mail.to.length, 1);
    assert.match(mail.subject, /^Tu Live Shop · Crear nuevo PIN$/);
    const token = tokenFrom(mail.html, 'client');

    const rows = await resets();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'client');
    assert.equal(rows[0].target, '573001112233');
    assert.deepEqual([...rows[0].user_ids].sort(), [ua.id, ub.id].sort());
    assert.equal(rows[0].token_hash, sha256(token));
    assert.notEqual(rows[0].token_hash, token);

    // Confirmar: PIN débil rechazado; PIN válido cambia las dos tiendas
    assert.equal((await app.post('/api/auth/reset/confirm', { token, secret: '123456' })).status, 400);
    assert.equal((await app.post('/api/auth/reset/confirm', { token, secret: '739261' })).status, 200);
    const login = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '739261' });
    assert.equal(login.status, 200);
    assert.equal(login.body.stores.length, 2);
  });

  it('WhatsApp/correo que no coinciden o WhatsApp corto: misma respuesta, sin correo', async () => {
    const pf = await createPortfolio('tienda-a');
    await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: '482915', email: 'ana@a.test' });
    for (const body of [
      { whatsapp: '573001112233', email: 'otra@a.test' },
      { whatsapp: '573009999999', email: 'ana@a.test' },
      { whatsapp: '3001', email: 'ana@a.test' },
      { whatsapp: '573001112233' },
    ]) {
      const r = await app.post('/api/auth/client/forgot-pin', body);
      assert.deepEqual({ status: r.status, body: r.body }, { status: 200, body: OK_RESET }, JSON.stringify(body));
    }
    assert.equal(smtp.inbox.length, 0);
    assert.equal((await resets()).length, 0);
  });

  it('si el SMTP rechaza el envío, borra la fila y responde igual', async () => {
    const pf = await createPortfolio('tienda-a');
    await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: '482915', email: 'ana@a.test' });
    smtp.rejectRecipients.add('ana@a.test');
    const r = await app.post('/api/auth/client/forgot-pin', { whatsapp: '573001112233', email: 'ana@a.test' });
    assert.deepEqual({ status: r.status, body: r.body }, { status: 200, body: OK_RESET });
    assert.equal(smtp.inbox.length, 0);
    assert.equal((await resets()).length, 0);

    // Tras el fallo, el límite por destino no se consumió
    smtp.rejectRecipients.clear();
    assert.equal((await app.post('/api/auth/client/forgot-pin', { whatsapp: '573001112233', email: 'ana@a.test' })).status, 200);
    assert.equal(smtp.inbox.length, 1);
  });
});

describe('SMTP_SECURE', () => {
  it('true/false manda sobre el puerto; sin definir se mantiene "todo menos 587"', () => {
    assert.equal(smtpSecure({ SMTP_PORT: '587' }), false);
    assert.equal(smtpSecure({ SMTP_PORT: '465' }), true);
    assert.equal(smtpSecure({}), true);
    assert.equal(smtpSecure({ SMTP_PORT: '2525' }), true);
    assert.equal(smtpSecure({ SMTP_PORT: '2525', SMTP_SECURE: 'false' }), false);
    assert.equal(smtpSecure({ SMTP_PORT: '587', SMTP_SECURE: 'TRUE' }), true);
    assert.equal(smtpSecure({ SMTP_PORT: '587', SMTP_SECURE: 'otro' }), false);
  });

  it('con SMTP_SECURE=false envía en claro por un puerto distinto de 587', async () => {
    await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
    const alt = await startSmtp(0);
    const saved = { port: process.env.SMTP_PORT, secure: process.env.SMTP_SECURE };
    Object.assign(process.env, { SMTP_PORT: String(alt.port), SMTP_SECURE: 'false' });
    try {
      assert.equal((await app.post('/api/auth/admin/forgot-password', { email: 'admin@a.test' })).status, 200);
      assert.equal(alt.inbox.length, 1);
      assert.equal(smtp.inbox.length, 0);
      tokenFrom(alt.inbox[0]!.html, 'admin');
    } finally {
      process.env.SMTP_PORT = saved.port;
      if (saved.secure === undefined) delete process.env.SMTP_SECURE; else process.env.SMTP_SECURE = saved.secure;
      await alt.close();
    }
  });
});
