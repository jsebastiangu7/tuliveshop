import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { resetDatabase, truncateAll, pool } from './helpers/db.js';
import { startApp } from './helpers/app.js';
import { createAdmin, createClient, createPortfolio } from './helpers/factories.js';

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => { await resetDatabase(); app = await startApp(); });
after(async () => { await app.close(); await pool.end(); });
beforeEach(truncateAll);

describe('POST /api/auth/admin/login', () => {
  it('devuelve token, cookie httpOnly y la tienda del admin', async () => {
    const pf = await createPortfolio('tienda-a');
    const admin = await createAdmin({ email: 'admin@a.test', password: 'secreta123', portfolioId: pf.id, mustChange: true });

    const r = await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'secreta123' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.user, { id: admin.id, role: 'admin', name: 'Admin Test', email: 'admin@a.test' });
    assert.deepEqual(r.body.portfolio, { id: pf.id, name: pf.name, slug: 'tienda-a' });
    assert.equal(r.body.must_change_password, true);

    const claims = jwt.verify(r.body.token, process.env.JWT_SECRET!) as any;
    assert.equal(claims.id, admin.id);
    assert.equal(claims.role, 'admin');
    assert.equal(claims.portfolio_id, pf.id);
    assert.equal(claims.exp - claims.iat, 7 * 24 * 3600);

    const cookie = r.headers.get('set-cookie') ?? '';
    assert.match(cookie, new RegExp(`^token=${r.body.token};`));
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
  });

  it('super_admin sin tienda: portfolio null; el correo no distingue mayúsculas', async () => {
    await createAdmin({ email: 'root@a.test', password: 'secreta123', role: 'super_admin' });
    const r = await app.post('/api/auth/admin/login', { email: 'ROOT@A.test', password: 'secreta123' });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.role, 'super_admin');
    assert.equal(r.body.portfolio, null);
    assert.equal(r.body.must_change_password, false);
  });

  it('contraseña incorrecta y correo inexistente dan el mismo 401', async () => {
    await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
    const bad = await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'otra-clave' });
    const unknown = await app.post('/api/auth/admin/login', { email: 'nadie@a.test', password: 'secreta123' });
    assert.equal(bad.status, 401);
    assert.deepEqual(bad.body, { error: 'Credenciales inválidas' });
    assert.equal(unknown.status, 401);
    assert.deepEqual(unknown.body, bad.body);
    assert.equal(bad.headers.get('set-cookie'), null);
  });

  it('rechaza admins inactivos y cuentas de cliente', async () => {
    const pf = await createPortfolio('tienda-a');
    await createAdmin({ email: 'off@a.test', password: 'secreta123', status: 'Inactivo' });
    await pool.query(
      `INSERT INTO users (portfolio_id, role, email, password_hash, name, status) SELECT $1,'client','cli@a.test',password_hash,'C','Activo' FROM users WHERE email='off@a.test'`,
      [pf.id]);
    assert.equal((await app.post('/api/auth/admin/login', { email: 'off@a.test', password: 'secreta123' })).status, 401);
    assert.equal((await app.post('/api/auth/admin/login', { email: 'cli@a.test', password: 'secreta123' })).status, 401);
  });
});

describe('POST /api/auth/client/login', () => {
  it('entra con WhatsApp (con formato) + PIN y firma un token de cliente por 30 días', async () => {
    const pf = await createPortfolio('tienda-a');
    const u = await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: '482915', email: 'c@a.test' });

    const r = await app.post('/api/auth/client/login', { whatsapp: '+57 300 111-2233', pin: '482915' });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.id, u.id);
    assert.equal(r.body.user.role, 'client');
    assert.equal(r.body.must_change_pin, false);
    assert.deepEqual(r.body.portfolio, { id: pf.id, slug: 'tienda-a', name: pf.name });
    assert.equal(r.body.stores.length, 1);
    const claims = jwt.verify(r.body.token, process.env.JWT_SECRET!) as any;
    assert.equal(claims.role, 'client');
    assert.equal(claims.exp - claims.iat, 30 * 24 * 3600);
    assert.match(r.headers.get('set-cookie') ?? '', /HttpOnly/);
  });

  it('varias tiendas: devuelve todas y portfolio_slug elige la principal', async () => {
    const a = await createPortfolio('tienda-a', { name: 'A tienda' });
    const b = await createPortfolio('tienda-b', { name: 'B tienda' });
    await createClient({ portfolioId: a.id, whatsapp: '573001112233', pin: '482915' });
    const ub = await createClient({ portfolioId: b.id, whatsapp: '573001112233', pin: '482915' });

    const r = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '482915', portfolio_slug: 'tienda-b' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.stores.map((s: any) => s.slug), ['tienda-a', 'tienda-b']);
    assert.equal(r.body.portfolio.id, b.id);
    assert.equal(r.body.user.id, ub.id);
  });

  it('solo entra a las tiendas donde coincide el PIN', async () => {
    const a = await createPortfolio('tienda-a');
    const b = await createPortfolio('tienda-b');
    await createClient({ portfolioId: a.id, whatsapp: '573001112233', pin: '482915' });
    await createClient({ portfolioId: b.id, whatsapp: '573001112233', pin: '739261' });
    const r = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '739261' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.stores.map((s: any) => s.slug), ['tienda-b']);
  });

  it('PIN incorrecto o cuenta inactiva → 401 genérico', async () => {
    const pf = await createPortfolio('tienda-a');
    await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: '482915' });
    await createClient({ portfolioId: pf.id, whatsapp: '573009998877', pin: '482915', status: 'Inactivo' });
    for (const body of [{ whatsapp: '573001112233', pin: '000999' }, { whatsapp: '573009998877', pin: '482915' }, { whatsapp: '570000000000', pin: '482915' }]) {
      const r = await app.post('/api/auth/client/login', body);
      assert.equal(r.status, 401);
      assert.deepEqual(r.body, { error: 'WhatsApp o PIN incorrectos' });
    }
  });

  it('cuenta sin activar (sin PIN, o PIN heredado 1234) → NOT_ACTIVATED, incluso enviando 1234', async () => {
    const pf = await createPortfolio('tienda-a');
    await createClient({ portfolioId: pf.id, whatsapp: '573001112233', pin: null, mustChangePin: true });
    await createClient({ portfolioId: pf.id, whatsapp: '573004445566', pin: '1234', mustChangePin: true });
    for (const whatsapp of ['573001112233', '573004445566']) {
      const r = await app.post('/api/auth/client/login', { whatsapp, pin: '1234' });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, 'NOT_ACTIVATED');
    }
  });

  it('tienda oculta: 403 solo si el PIN es correcto; las visibles siguen entrando', async () => {
    const hidden = await createPortfolio('oculta', { hidden: true });
    const visible = await createPortfolio('visible');
    await createClient({ portfolioId: hidden.id, whatsapp: '573001112233', pin: '482915' });
    assert.equal((await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '000999' })).status, 401);
    const only = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '482915' });
    assert.equal(only.status, 403);

    await createClient({ portfolioId: visible.id, whatsapp: '573001112233', pin: '482915' });
    const both = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '482915' });
    assert.equal(both.status, 200);
    assert.deepEqual(both.body.stores.map((s: any) => s.slug), ['visible']);
  });
});
