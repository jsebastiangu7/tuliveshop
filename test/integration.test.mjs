// Pruebas de integración: levantan el servidor real contra una base PostgreSQL VACÍA y desechable.
//
//   TEST_DATABASE_URL=postgres://usuario:clave@localhost:5432/tuliveshop_test npm test
//
// ⚠ La base se BORRA por completo al empezar: el nombre debe contener "test" (protección contra accidentes).
// Cubre: esquema base (db/schema.sql) contra todas las consultas del panel, abonos (doble aprobación y
// referencias repetidas), vencimiento de bolsitas y límite por cliente, y aislamiento del tiempo real.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import { io } from 'socket.io-client';

const RAW = process.env.TEST_DATABASE_URL;
if (!RAW) { console.error('Define TEST_DATABASE_URL (base desechable; su nombre debe contener "test").'); process.exit(1); }
const dbUrl = new URL(RAW);
if (!/test/i.test(dbUrl.pathname)) { console.error('Por seguridad, el nombre de la base de pruebas debe contener "test".'); process.exit(1); }

const PORT = 3990 + Math.floor(Math.random() * 9);
const B = `http://localhost:${PORT}`;
const SECRET = 'test-secret-' + Math.random();
const PA = '11111111-1111-1111-1111-111111111111', PB = '22222222-2222-2222-2222-222222222222';
const ADMIN_ID = 'aaaaaaaa-0000-0000-0000-000000000001', ADMIN_B_ID = 'bbbbbbbb-0000-0000-0000-000000000001', SUPER_ID = 'ffffffff-0000-0000-0000-000000000001';
const C1_ID = 'cccccccc-0000-0000-0000-000000000001', C2_ID = 'cccccccc-0000-0000-0000-000000000002';
const PROD = 'dddddddd-0000-0000-0000-000000000001';
const tok = (id, role, pf) => jwt.sign({ id, role, portfolio_id: pf }, SECRET);
const ADMIN = tok(ADMIN_ID, 'admin', PA), ADMIN_B = tok(ADMIN_B_ID, 'admin', PB), SUPER = tok(SUPER_ID, 'super_admin', null);
const C1 = tok(C1_ID, 'client', PA), C2 = tok(C2_ID, 'client', PA);

const pool = new pg.Pool({ connectionString: RAW });
const one = async (q, p = []) => { const { rows } = await pool.query(q, p); return rows[0] ? Object.values(rows[0])[0] : undefined; };
const call = async (t, method, path, body) => {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let server, serverLog = '';
const got = { anon: [], adminB: [], adminA: [], c1: [], c2: [] };
const sockets = [];

before(async () => {
  // Base vacía → el servidor crea todo desde db/schema.sql + ensureSchema()
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env, PORT: String(PORT), JWT_SECRET: SECRET, DRAFT_SWEEP_MS: '1000', DATABASE_URL: '',
      DB_HOST: dbUrl.hostname, DB_PORT: dbUrl.port || '5432', DB_USER: decodeURIComponent(dbUrl.username),
      DB_PASSWORD: decodeURIComponent(dbUrl.password), DB_NAME: dbUrl.pathname.slice(1), DB_SSL: dbUrl.searchParams.get('sslmode') === 'require' ? 'true' : 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  for (let i = 0; i < 100 && !serverLog.includes('Servidor en'); i++) await sleep(200);
  assert.ok(serverLog.includes('Servidor en'), 'el servidor no arrancó:\n' + serverLog);
  assert.ok(!serverLog.includes('⚠'), 'el esquema dio advertencias al arrancar:\n' + serverLog);

  await pool.query(`
    INSERT INTO portfolios (id, name, slug, bre_b_key, whatsapp_number) VALUES
      ('${PA}', 'Tienda A', 'tienda-a', 'llave', '3001234567'), ('${PB}', 'Tienda B', 'tienda-b', 'llave', '3001234567');
    INSERT INTO users (id, portfolio_id, role, name, email, whatsapp) VALUES
      ('${SUPER_ID}', NULL, 'super_admin', 'Super', 'super@test.local', NULL),
      ('${ADMIN_ID}', '${PA}', 'admin', 'Admin A', 'a@test.local', NULL),
      ('${ADMIN_B_ID}', '${PB}', 'admin', 'Admin B', 'b@test.local', NULL),
      ('${C1_ID}', '${PA}', 'client', 'Cliente 1', 'c@test.local', '3000000001'),
      ('${C2_ID}', '${PA}', 'client', 'Cliente 2', 'c@test.local', '3000000002');
    INSERT INTO products (id, portfolio_id, name, price, stock) VALUES ('${PROD}', '${PA}', 'Aretes', 20000, 15);`);

  const mk = (auth, key) => new Promise((res, rej) => {
    const s = io(B, { auth, transports: ['websocket'] });
    sockets.push(s);
    s.on('connect_error', rej);
    s.on('connect', () => { s.emit('join-portfolio', PA); res(s); });
    for (const ev of ['payment-reported', 'report-resolved', 'stock-updated', 'reservation-request']) s.on(ev, p => got[key].push([ev, p]));
  });
  await Promise.all([mk({}, 'anon'), mk({ token: ADMIN_B }, 'adminB'), mk({ token: ADMIN }, 'adminA'), mk({ token: C1 }, 'c1'), mk({ token: C2 }, 'c2')]);
  await sleep(200);
});

after(async () => {
  sockets.forEach(s => s.close());
  server?.kill();
  await pool.end();
});

test('el esquema base sirve a todas las consultas del panel (ninguna da error 500)', async () => {
  const admin = ['/dashboard', '/overview', '/export-data?sections=resumen,pedidos,lineas,abonos,clientes,inventario,logistica,cartera', '/analytics', '/products', '/categories', '/kits', '/clients', '/orders',
    '/orders/next-number', '/payments', '/logistics', '/expenses', '/expenses/recurring', '/finance/summary', '/goals', '/donations',
    '/settings', '/backup-json', '/orders/reports/pending'].map(p => ['admin', ADMIN, '/api/admin' + p]);
  const others = [['super', SUPER, '/api/super/portfolios'], ['público', null, '/api/products/portfolio/tienda-a'],
    ['público', null, '/api/products/kits/tienda-a'], ['público', null, '/api/products/config/tienda-a'], ['cliente', C1, '/api/orders/mine']];
  const bad = [];
  for (const [who, t, path] of [...admin, ...others]) {
    const r = await call(t, 'GET', path);
    if (r.status !== 200) bad.push(`${who} ${path} → ${r.status} ${r.body.error || ''}`);
  }
  assert.deepEqual(bad, []);
});

test('límite de unidades por cliente y plazo configurable', async () => {
  const o = await call(C1, 'POST', '/api/orders');
  let r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 10 });
  assert.equal(r.status, 200, r.body.error);
  r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /máximo 10/);

  // Venta normal: el máximo es de 1 a 10; más (o 0 = sin límite) exige «Vender al por mayor», sin guardar nada a medias
  let cfg = await call(ADMIN, 'GET', '/api/admin/settings');
  assert.equal(cfg.body.wholesale_enabled, false);
  assert.equal(cfg.body.max_qty_per_client, 10);
  for (const max_qty_per_client of [0, 11, 50]) {
    r = await call(ADMIN, 'PUT', '/api/admin/settings', { max_qty_per_client, draft_hold_hours: 3 });
    assert.equal(r.status, 400, `sin al por mayor no acepta ${max_qty_per_client}`);
    assert.match(r.body.error, /Vender al por mayor/);
  }
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { max_qty_per_client: 2.5 })).status, 400);
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { wholesale_enabled: 'sí' })).status, 400);
  assert.equal((await call(ADMIN, 'GET', '/api/admin/settings')).body.draft_hold_hours, 12, 'un PUT rechazado no guarda nada');

  // Al por mayor: máximo propio; la tienda B no se ve afectada
  r = await call(ADMIN, 'PUT', '/api/admin/settings', { wholesale_enabled: true, max_qty_per_client: 12, draft_hold_hours: 3 });
  assert.equal(r.status, 200, r.body.error);
  cfg = await call(ADMIN, 'GET', '/api/admin/settings');
  assert.deepEqual([cfg.body.wholesale_enabled, cfg.body.max_qty_per_client, cfg.body.draft_hold_hours], [true, 12, 3]);
  assert.deepEqual([(await call(ADMIN_B, 'GET', '/api/admin/settings')).body.wholesale_enabled], [false]);
  r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 2 });
  assert.equal(r.status, 200, 'al por mayor: 12 unidades');
  r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /máximo 12/);
  assert.equal(Number(await one(`SELECT round(extract(epoch FROM expires_at - now()) / 3600) FROM orders WHERE id = $1`, [o.body.id])), 3);

  // Desactivar: vuelve a máximo 10 aunque el guardado sea 12, y al reactivar recupera el 12
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { wholesale_enabled: false })).status, 200);
  assert.equal((await call(ADMIN, 'GET', '/api/admin/settings')).body.max_qty_per_client, 10);
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { wholesale_enabled: true })).status, 200);
  assert.equal((await call(ADMIN, 'GET', '/api/admin/settings')).body.max_qty_per_client, 12);

  // Al por mayor sin límite (0)
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { max_qty_per_client: 0 })).status, 200);
  r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  assert.equal(r.status, 200, 'con límite 0 no hay tope');

  // Venta normal con máximo menor a 10
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { wholesale_enabled: false, max_qty_per_client: 5, draft_hold_hours: 12 })).status, 200);
  const o5 = await call(C2, 'POST', '/api/orders');
  assert.equal((await call(C2, 'POST', `/api/orders/${o5.body.id}/items`, { product_id: PROD, quantity: 6 })).status, 409);
  await pool.query(`DELETE FROM orders WHERE id = $1`, [o5.body.id]);
  assert.equal((await call(ADMIN, 'PUT', '/api/admin/settings', { max_qty_per_client: 10 })).status, 200);

  // Borrador vencido que aún no barrió el servidor: no revive (y el texto dispara el reintento de la app)
  const cat = await call(null, 'GET', '/api/products/portfolio/tienda-a');
  assert.equal(Number(cat.body[0].available), 2);
  await pool.query(`UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`, [o.body.id]);
  r = await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /ya no puede modificarse/);
  const cat2 = await call(null, 'GET', '/api/products/portfolio/tienda-a');
  assert.equal(Number(cat2.body[0].available), 15, 'stock liberado');
});

test('el barrido vence bolsitas abandonadas de cualquier cliente', async () => {
  const o = await call(C2, 'POST', '/api/orders');
  await call(C2, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 4 });
  await pool.query(`UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`, [o.body.id]);
  let status;
  for (let i = 0; i < 30 && status !== 'expired'; i++) { await sleep(200); status = await one(`SELECT status FROM orders WHERE id = $1`, [o.body.id]); }
  assert.equal(status, 'expired');
});

let firstOrderNumber;
test('un abono no se puede aprobar dos veces (aprobaciones simultáneas)', async () => {
  const o = await call(C2, 'POST', '/api/orders');
  firstOrderNumber = o.body.order_number;
  await call(C2, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 2 });
  const rep = await call(C2, 'POST', `/api/orders/${o.body.id}/separar`, { amount: 15000 });
  assert.equal(rep.status, 200, rep.body.error);
  const reportId = await one(`SELECT id FROM payment_reports WHERE order_id = $1 AND status = 'pending'`, [o.body.id]);
  const res = await Promise.all([1, 2, 3].map(() => call(ADMIN, 'POST', `/api/orders/reports/${reportId}/resolve`, { decision: 'approve', reference: 'TRX 9988 77' })));
  assert.deepEqual(res.map(r => r.status).sort(), [200, 404, 404]);
  assert.equal(Number(await one(`SELECT count(*) FROM payments WHERE order_id = $1`, [o.body.id])), 1);
  assert.equal(await one(`SELECT reference FROM payments WHERE order_id = $1`, [o.body.id]), 'TRX 9988 77');
});

test('referencia repetida: advierte con el número de pedido y solo registra si se confirma', async () => {
  const o = await call(C1, 'POST', '/api/orders');
  await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });

  let r = await call(ADMIN, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 5000, reference: 'trx-998877' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'DUP_REFERENCE');
  assert.equal(r.body.error, `Referencia ya existe en un pedido: ${firstOrderNumber}`);
  assert.equal(Number(await one(`SELECT count(*) FROM payments WHERE order_id = $1`, [o.body.id])), 0);

  r = await call(ADMIN, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 5000, reference: 'trx-998877', allow_duplicate_reference: true });
  assert.equal(r.status, 200, 'confirmando sí se registra');
  r = await call(ADMIN, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 1000, reference: 'NUEVA-1' });
  assert.equal(r.status, 200);

  const payId = await one(`SELECT id FROM payments WHERE reference = 'NUEVA-1'`);
  assert.equal((await call(ADMIN, 'PUT', `/api/admin/payments/${payId}`, { reference: 'NUEVA-1', amount: 1000 })).status, 200, 'sin cambiar la referencia no advierte');
  assert.equal((await call(ADMIN, 'PUT', `/api/admin/payments/${payId}`, { reference: 'TRX998877', amount: 1000 })).body.code, 'DUP_REFERENCE');
  assert.equal((await call(ADMIN_B, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 1000 })).status, 404, 'otra tienda no puede abonar');

  await call(C1, 'POST', `/api/orders/${o.body.id}/separar`, { amount: 14000 });
  const reportId = await one(`SELECT id FROM payment_reports WHERE order_id = $1 AND status = 'pending'`, [o.body.id]);
  r = await call(ADMIN, 'POST', `/api/orders/reports/${reportId}/resolve`, { decision: 'approve', reference: 'nueva 1' });
  assert.equal(r.status, 409);
  assert.equal(await one(`SELECT status FROM payment_reports WHERE id = $1`, [reportId]), 'pending', 'no se aprobó');
  r = await call(ADMIN, 'POST', `/api/orders/reports/${reportId}/resolve`, { decision: 'approve', reference: 'nueva 1', allow_duplicate_reference: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.new_status, 'paid');
  assert.equal(Number(await one(`SELECT count(*) FROM shipments WHERE order_id = $1`, [o.body.id])), 1);
});

test('tiempo real: cada quien recibe solo lo suyo', async () => {
  await sleep(300);
  const n = (k, e) => got[k].filter(x => x[0] === e).length;
  assert.equal(n('anon', 'payment-reported') + n('anon', 'report-resolved'), 0, 'un anónimo no ve abonos');
  assert.ok(n('anon', 'stock-updated') > 0, 'un anónimo sí recibe el aviso de stock');
  assert.ok(got.anon.every(x => Object.keys(x[1]).length === 0), 'el aviso público no lleva datos');
  assert.equal(n('adminB', 'payment-reported') + n('adminB', 'report-resolved'), 0, 'el admin de otra tienda no ve abonos');
  assert.equal(n('adminA', 'payment-reported'), 2);
  assert.equal(n('adminA', 'report-resolved'), 2);
  assert.equal(n('c1', 'payment-reported'), 0, 'un cliente no ve abonos ajenos');
  assert.equal(n('c1', 'report-resolved'), 1);
  assert.ok(got.c1.filter(x => x[0] === 'report-resolved').every(x => x[1].clientId === C1_ID));
  assert.equal(n('c2', 'report-resolved'), 1);
});
