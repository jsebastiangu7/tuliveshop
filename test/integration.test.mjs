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
const ADMIN_C_ID = 'aaaaaaaa-0000-0000-0000-000000000003';   // admin con cambio de contraseña obligatorio
const ENC_KEY = 'clave-de-prueba-' + Math.random();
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
      ...process.env, PORT: String(PORT), JWT_SECRET: SECRET, DRAFT_SWEEP_MS: '1000', DATABASE_URL: '', ENCRYPTION_KEY: ENC_KEY,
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
    INSERT INTO products (id, portfolio_id, name, price, stock) VALUES ('${PROD}', '${PA}', 'Aretes', 20000, 15);
    INSERT INTO users (id, portfolio_id, role, name, email, must_change_password) VALUES ('${ADMIN_C_ID}', '${PA}', 'admin', 'Admin C', 'ac@test.local', TRUE);
    INSERT INTO users (portfolio_id, role, name, whatsapp) SELECT '${PA}', 'client', 'Masivo ' || g, '31000000' || lpad(g::text, 2, '0') FROM generate_series(1, 20) g;`);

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
  assert.equal((await call(ADMIN_B, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 1000, reference: 'OTRA-TIENDA-1' })).status, 404, 'otra tienda no puede abonar');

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

test('cambiar la contraseña cierra las demás sesiones y entrega un token nuevo', async () => {
  const old = tok(ADMIN_C_ID, 'admin', PA);
  assert.equal((await call(old, 'GET', '/api/admin/settings')).status, 200);
  let r = await call(old, 'POST', '/api/auth/admin/change-password', { new_password: 'corta' });
  assert.equal(r.status, 400, 'mínimo 8 caracteres');
  r = await call(old, 'POST', '/api/auth/admin/change-password', { new_password: 'NuevaClave2026' });
  assert.equal(r.status, 200, r.body.error);
  assert.ok(r.body.token, 'devuelve token nuevo');
  assert.equal((await call(old, 'GET', '/api/admin/settings')).status, 401, 'el token anterior ya no sirve');
  const fresh = r.body.token;
  assert.equal((await call(fresh, 'GET', '/api/admin/settings')).status, 200, 'el token nuevo sí');
  // Ya no es el cambio obligatorio: exige la contraseña actual
  r = await call(fresh, 'POST', '/api/auth/admin/change-password', { new_password: 'OtraClave2026', current_password: 'equivocada' });
  assert.equal(r.status, 400);
  r = await call(fresh, 'POST', '/api/auth/admin/change-password', { new_password: 'OtraClave2026', current_password: 'NuevaClave2026' });
  assert.equal(r.status, 200, r.body.error);
  // El super administrador lo inactiva: su sesión se cierra al instante
  const latest = r.body.token;
  assert.equal((await call(SUPER, 'PUT', `/api/super/admins/${ADMIN_C_ID}`, { status: 'Inactivo' })).status, 200);
  assert.equal((await call(latest, 'GET', '/api/admin/settings')).status, 401);
});

test('cambiar el PIN cierra las sesiones anteriores del cliente y entrega token nuevo', async () => {
  const old = tok(C2_ID, 'client', PA);
  const r = await call(old, 'POST', '/api/auth/client/change-pin', { new_pin: '482913' });
  assert.equal(r.status, 200, r.body.error);
  assert.ok(r.body.token && r.body.tokens[C2_ID]);
  assert.equal((await call(old, 'GET', '/api/orders/mine')).status, 401);
  assert.equal((await call(r.body.token, 'GET', '/api/orders/mine')).status, 200);
});

test('números de pedido: 20 clientes a la vez reciben números distintos; doble toque = una bolsita', async () => {
  const { rows } = await pool.query(`SELECT id FROM users WHERE name LIKE 'Masivo %'`);
  const res = await Promise.all(rows.map(u => call(tok(u.id, 'client', PA), 'POST', '/api/orders')));
  assert.ok(res.every(r => r.status === 200), JSON.stringify(res.filter(r => r.status !== 200)));
  const nums = res.map(r => r.body.order_number);
  assert.equal(new Set(nums).size, 20, 'sin números repetidos');
  const t = tok(rows[0].id, 'client', PA);
  await pool.query(`UPDATE orders SET status = 'canceled' WHERE client_id = $1`, [rows[0].id]);
  const two = await Promise.all([call(t, 'POST', '/api/orders'), call(t, 'POST', '/api/orders')]);
  assert.equal(two[0].body.id, two[1].body.id, 'el doble toque devuelve la misma bolsita');
  assert.ok(await one(`SELECT 1 FROM pg_indexes WHERE indexname = 'orders_number_uq'`), 'índice único creado');
});

test('documentos de identidad: se guardan cifrados y se descargan intactos', async () => {
  const pdf = Buffer.from('%PDF-1.4 cedula de prueba ' + 'x'.repeat(500));
  const r = await call(SUPER, 'PUT', `/api/super/admins/${ADMIN_ID}/document`, { id_document: { name: 'cedula.pdf', type: 'application/pdf', data: pdf.toString('base64'), consent: true } });
  assert.equal(r.status, 200, r.body.error);
  const stored = await one(`SELECT data FROM admin_documents WHERE user_id = $1`, [ADMIN_ID]);
  assert.equal(stored.subarray(0, 5).toString(), 'TLSD1', 'en la base está cifrado');
  assert.ok(!stored.includes(Buffer.from('cedula de prueba')), 'el contenido no aparece en claro');
  const dl = await fetch(`${B}/api/super/admins/${ADMIN_ID}/document`, { headers: { Authorization: 'Bearer ' + SUPER } });
  assert.equal(dl.status, 200);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(pdf), 'se descarga idéntico');

  // Documento antiguo sin cifrar → se cifra con encryptLegacyDocuments (lo que hace el servidor al arrancar)
  await pool.query(`INSERT INTO admin_documents (user_id, portfolio_id, file_name, mime_type, size_bytes, data) VALUES ($1, $2, 'viejo.pdf', 'application/pdf', 4, $3)`, [ADMIN_B_ID, PB, Buffer.from('%PDF')]);
  Object.assign(process.env, { ENCRYPTION_KEY: ENC_KEY, DATABASE_URL: '', DB_HOST: dbUrl.hostname, DB_PORT: dbUrl.port || '5432', DB_USER: decodeURIComponent(dbUrl.username), DB_PASSWORD: decodeURIComponent(dbUrl.password), DB_NAME: dbUrl.pathname.slice(1) });
  const { encryptLegacyDocuments } = await import('../src/utils/docCrypto.ts');
  const { pool: appPool } = await import('../src/db.ts');
  await encryptLegacyDocuments();
  await appPool.end();
  const legacy = await one(`SELECT data FROM admin_documents WHERE user_id = $1`, [ADMIN_B_ID]);
  assert.equal(legacy.subarray(0, 5).toString(), 'TLSD1');
  const dl2 = await fetch(`${B}/api/super/admins/${ADMIN_B_ID}/document`, { headers: { Authorization: 'Bearer ' + SUPER } });
  assert.equal(Buffer.from(await dl2.arrayBuffer()).toString(), '%PDF');
});

test('errores: sin detalles internos, cuerpo grande rechazado y texto del cliente limpio', async () => {
  const r = await call(ADMIN, 'GET', '/api/admin/orders/no-es-un-id');
  assert.ok([404, 500].includes(r.status));
  assert.doesNotMatch(JSON.stringify(r.body), /invalid input|syntax|uuid|relation|column/i, 'no expone SQL');

  const big = await fetch(`${B}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + C1 }, body: JSON.stringify({ x: 'a'.repeat(2 * 1024 * 1024) }) });
  assert.equal(big.status, 413);
  assert.match((await big.json()).error, /demasiado grandes/);

  const bad = await fetch(`${B}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + C1 }, body: '{roto' });
  assert.equal(bad.status, 400);

  const me = await call(C1, 'PUT', '/api/auth/client/me', { name: '<img src=x onerror=alert(1)>Ana', city: 'Cali<script>', address: 'Calle 1' });
  assert.equal(me.status, 200, me.body.error);
  assert.equal(await one(`SELECT name FROM users WHERE id = $1`, [C1_ID]), 'img src=x onerror=alert(1)Ana');
  assert.equal(await one(`SELECT city FROM users WHERE id = $1`, [C1_ID]), 'Caliscript');
  const em = await call(C1, 'PUT', '/api/auth/client/me', { name: 'Ana', email: '"><svg/onload=x>@a.co' });
  assert.equal(em.status, 400, 'correo con marcado rechazado');
});

test('la referencia es obligatoria y ninguna se repite sin advertencia', async () => {
  const o = await call(C1, 'POST', '/api/orders');
  await call(C1, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  const pay = (body) => call(ADMIN, 'POST', `/api/admin/orders/${o.body.id}/payments`, { amount: 1000, ...body });

  for (const reference of [undefined, '', '   ', '12', 'a-b-c']) {
    const r = await pay({ reference });
    assert.equal(r.status, 400, `sin referencia válida (${JSON.stringify(reference)}) no se registra`);
    assert.match(r.body.error, /obligatoria/);
  }
  assert.equal(Number(await one(`SELECT count(*) FROM payments WHERE order_id = $1`, [o.body.id])), 0);

  // «PANDALA KAWAII» ya no es excepción (los descuentos tienen su propio medio): se repite con advertencia
  assert.equal((await pay({ reference: 'PANDALA KAWAII' })).status, 200);
  assert.equal((await pay({ reference: 'pandala-kawaii' })).body.code, 'DUP_REFERENCE');
  assert.equal((await pay({ reference: 'BANCO-777888' })).status, 200);
  assert.equal((await pay({ reference: 'banco 777888' })).body.code, 'DUP_REFERENCE');

  // Editar: no puede quedar sin referencia (tampoco un abono antiguo sin ella)
  const pid = await one(`SELECT id FROM payments WHERE order_id = $1 ORDER BY created_at LIMIT 1`, [o.body.id]);
  assert.equal((await call(ADMIN, 'PUT', `/api/admin/payments/${pid}`, { amount: 1000, reference: '' })).status, 400);
  await pool.query(`UPDATE payments SET reference = NULL WHERE id = $1`, [pid]);
  assert.equal((await call(ADMIN, 'PUT', `/api/admin/payments/${pid}`, { amount: 900 })).status, 400);
  assert.equal((await call(ADMIN, 'PUT', `/api/admin/payments/${pid}`, { amount: 900, reference: 'BANCO-NUEVA-55' })).status, 200);

  // Aprobar un reporte exige referencia; rechazar no
  await pool.query(`DELETE FROM payments WHERE order_id = $1`, [o.body.id]);
  await call(C1, 'POST', `/api/orders/${o.body.id}/separar`, { amount: 20000 });
  const rid = await one(`SELECT id FROM payment_reports WHERE order_id = $1 AND status = 'pending'`, [o.body.id]);
  let r = await call(ADMIN, 'POST', `/api/orders/reports/${rid}/resolve`, { decision: 'approve' });
  assert.equal(r.status, 400);
  assert.equal(await one(`SELECT status FROM payment_reports WHERE id = $1`, [rid]), 'pending', 'sin referencia no se aprueba');
  r = await call(ADMIN, 'POST', `/api/orders/reports/${rid}/resolve`, { decision: 'approve', reference: 'BANCO-REPORTE-1' });
  assert.equal(r.status, 200, r.body.error);

  // (el cliente 2 cambió su PIN en otra prueba: su token anterior quedó revocado; se usa otro cliente)
  const c2 = tok(await one(`SELECT id FROM users WHERE name = 'Masivo 2'`), 'client', PA);
  const o2 = await call(c2, 'POST', '/api/orders');
  await call(c2, 'POST', `/api/orders/${o2.body.id}/items`, { product_id: PROD, quantity: 1 });
  await call(c2, 'POST', `/api/orders/${o2.body.id}/separar`, { amount: 20000 });
  const rid2 = await one(`SELECT id FROM payment_reports WHERE order_id = $1 AND status = 'pending'`, [o2.body.id]);
  assert.equal((await call(ADMIN, 'POST', `/api/orders/reports/${rid2}/resolve`, { decision: 'reject' })).status, 200, 'rechazar no pide referencia');
});

test('«Descuento aplicado»: baja el total, no es dinero cobrado y no pide referencia', async () => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  const fin = async () => (await call(ADMIN, 'GET', `/api/admin/finance/summary?from=${today}&to=${today}`)).body;
  const c3 = tok(await one(`SELECT id FROM users WHERE name = 'Masivo 3'`), 'client', PA);
  await call(ADMIN, 'PUT', '/api/admin/settings', { max_qty_per_client: 10 });
  const o = await call(c3, 'POST', '/api/orders');
  await call(c3, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 2 });   // 2 × 20.000 = 40.000
  const before = await fin();
  const disc = (body) => call(ADMIN, 'POST', `/api/admin/orders/${o.body.id}/discounts`, body);

  // Validaciones
  assert.equal((await disc({})).status, 400);
  assert.equal((await disc({ percent: 0 })).status, 400);
  assert.equal((await disc({ percent: 150 })).status, 400);
  assert.equal((await disc({ amount: 50000 })).status, 400, 'no puede superar el saldo');
  assert.equal((await call(ADMIN_B, 'POST', `/api/admin/orders/${o.body.id}/discounts`, { amount: 1000 })).status, 404, 'otra tienda no');

  // Por porcentaje: 10% de 40.000 = 4.000 (calculado en el servidor), sin referencia
  let r = await disc({ percent: 10, amount: 999999 });
  assert.equal(r.status, 200, r.body.error);
  assert.equal(r.body.amount, 4000, 'el % manda y se calcula sobre el subtotal');
  assert.equal(r.body.total, 36000);
  assert.equal(r.body.balance, 36000);
  // Por monto
  r = await disc({ amount: 6000 });
  assert.equal(r.body.subtotal, 40000);
  assert.equal(r.body.discount, 10000);
  assert.equal(r.body.balance, 30000);
  assert.equal(Number(await one(`SELECT count(*) FROM payments WHERE order_id = $1`, [o.body.id])), 0, 'no se registró como abono');

  // Finanzas: las ventas bajan 10.000 y lo cobrado NO sube
  const after = await fin();
  assert.equal(Math.round(after.ventas - before.ventas), -10000, 'las ventas bajan exactamente lo descontado');
  assert.equal(after.cobrado, before.cobrado);

  // Lo ve el cliente (bolsita y factura) y aparece en la lista de pedidos del panel
  const mine = (await call(c3, 'GET', '/api/orders/mine')).body.find(x => x.id === o.body.id);
  assert.equal(mine.total, 30000); assert.equal(mine.discount, 10000);
  const inv = (await call(c3, 'GET', `/api/orders/${o.body.id}/invoice`)).body;
  assert.equal(inv.discounts.length, 2); assert.equal(inv.balance, 30000);
  const list = (await call(ADMIN, 'GET', '/api/admin/orders')).body.find(x => x.id === o.body.id);
  assert.equal(list.total, 30000); assert.equal(list.balance, 30000);

  // Descuento por el saldo completo → queda Pagada (con ficha de envío); quitarlo la devuelve a Apartada
  r = await disc({ amount: 30000 });
  assert.equal(r.body.new_status, 'paid');
  assert.equal(Number(await one(`SELECT count(*) FROM shipments WHERE order_id = $1`, [o.body.id])), 1);
  const did = (await call(ADMIN, 'GET', `/api/admin/orders/${o.body.id}`)).body.discounts.at(-1).id;
  r = await call(ADMIN, 'DELETE', `/api/admin/discounts/${did}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.new_status, 'apartada');
  assert.equal(r.body.balance, 30000);
  const recent = (await call(ADMIN, 'GET', '/api/admin/payments')).body;
  assert.ok(recent.some(x => x.kind === 'discount' && x.order_id === o.body.id), 'aparece en «Últimos abonos» marcado como descuento');
});

test('script: los abonos antiguos «PANDALA KAWAII» se convierten en descuentos (solo con --apply)', async () => {
  const c4 = tok(await one(`SELECT id FROM users WHERE name = 'Masivo 4'`), 'client', PA);
  const o = await call(c4, 'POST', '/api/orders');
  await call(c4, 'POST', `/api/orders/${o.body.id}/items`, { product_id: PROD, quantity: 1 });
  await pool.query(`INSERT INTO payments (portfolio_id, order_id, amount, method, reference, payment_date) VALUES ($1, $2, 5000, 'Otro', 'Pandala Kawaii', CURRENT_DATE)`, [PA, o.body.id]);
  const balBefore = (await call(ADMIN, 'GET', `/api/admin/orders/${o.body.id}`)).body.balance;
  const env = { ...process.env, DATABASE_URL: '', DB_HOST: dbUrl.hostname, DB_PORT: dbUrl.port || '5432', DB_USER: decodeURIComponent(dbUrl.username), DB_PASSWORD: decodeURIComponent(dbUrl.password), DB_NAME: dbUrl.pathname.slice(1), DB_SSL: 'false' };
  const run = (args) => new Promise((res) => { const p = spawn(process.execPath, ['--import', 'tsx', 'scripts/convert-pk-payments.ts', ...args], { env }); let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('close', code => res({ code, out })); });
  let r = await run([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /No se cambió nada/);
  assert.ok(Number(await one(`SELECT count(*) FROM payments WHERE reference ILIKE 'pandala%'`)) >= 1, 'sin --apply no cambia');
  r = await run(['--apply']);
  assert.equal(r.code, 0, r.out);
  assert.equal(Number(await one(`SELECT count(*) FROM payments WHERE regexp_replace(lower(reference), '[^a-z]', '', 'g') = 'pandalakawaii'`)), 0);
  assert.equal(Number(await one(`SELECT count(*) FROM order_discounts WHERE order_id = $1`, [o.body.id])), 1);
  assert.equal((await call(ADMIN, 'GET', `/api/admin/orders/${o.body.id}`)).body.balance, balBefore, 'el saldo no cambia');
});

test('política del navegador: código en línea prohibido en todas las páginas', async () => {
  const csp = async (path) => (await fetch(B + path)).headers.get('content-security-policy') || '';
  for (const path of ['/', '/?t=tienda', '/client.html', '/client', '/super.html', '/legal.html', '/activar.html', '/reset.html', '/index.html', '/landing.html', '/admin.html', '/admin']) {
    const v = await csp(path);
    assert.ok(!v.includes("'unsafe-inline' https://cdnjs") && v.includes("script-src-attr 'none'"), `${path} debe ser estricta: ${v}`);
  }
  // Ninguna página estricta puede traer <script> sin src ni on…="…" (se romperían en silencio)
  const fs = await import('node:fs');
  for (const f of ['client', 'landing', 'index', 'super', 'legal', 'activar', 'reset', 'admin']) {
    const html = fs.readFileSync(`public/${f}.html`, 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>/i.test(html), `${f}.html tiene <script> en línea`);
    assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html), `${f}.html tiene manejadores on…="…"`);
  }
  for (const f of ['client', 'landing', 'index-page', 'super', 'legal', 'activar', 'reset', 'wallets', 'actions', 'admin', 'admin-actions', 'admin-theme', 'finance', 'scanner']) {
    assert.ok(!/\son[a-z]+=\\?["']/.test(fs.readFileSync(`public/${f}.js`, 'utf8').replace(/\/\/.*$/gm, '')), `${f}.js genera manejadores on…="…"`);
  }
});

test('estilo visual: las tiendas que ya existían conservan cristal líquido; las nuevas nacen con botones planos', async () => {
  // Simula una base anterior a la columna ui_style con una tienda existente, y corre la migración real
  await pool.query(`ALTER TABLE portfolios DROP COLUMN IF EXISTS ui_style`);
  const { rows: [old] } = await pool.query(`INSERT INTO portfolios (name, slug) VALUES ('Tienda vieja', 'tienda-vieja') RETURNING id`);
  const env = { ...process.env, DATABASE_URL: '', DB_HOST: dbUrl.hostname, DB_PORT: dbUrl.port || '5432', DB_USER: decodeURIComponent(dbUrl.username), DB_PASSWORD: decodeURIComponent(dbUrl.password), DB_NAME: dbUrl.pathname.slice(1), DB_SSL: 'false' };
  const code = await new Promise((res) => {
    const p = spawn(process.execPath, ['--import', 'tsx', '-e', "const m = await import('./src/schema.ts'); await m.ensureSchema(); process.exit(0);"], { env });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('close', (c) => { if (c) console.error(out); res(c); });
  });
  assert.equal(code, 0);
  assert.equal(await one(`SELECT ui_style FROM portfolios WHERE id = $1`, [old.id]), 'glass', 'la tienda existente conserva el cristal');
  // Tienda nueva creada por el superadministrador → plana, y la tienda pública lo informa
  const r = await call(SUPER, 'POST', '/api/super/portfolios', { name: 'Tienda Nueva Estilo', slug: 'tienda-nueva-estilo', bre_b_key: '@nueva', whatsapp_number: '3001112233' });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(await one(`SELECT ui_style FROM portfolios WHERE slug = 'tienda-nueva-estilo'`), 'flat');
  assert.equal((await call(null, 'GET', '/api/products/config/tienda-nueva-estilo')).body.ui_style, 'flat');
  assert.equal((await call(null, 'GET', '/api/products/config/tienda-vieja')).body.ui_style, 'glass');
  assert.ok(['flat', 'glass'].includes((await call(ADMIN, 'GET', '/api/admin/settings')).body.ui_style));
});

test('oferta de lanzamiento: máximo 100 tiendas por región y el super administrador ve región, oferta e inicio', async () => {
  // Llena 99 cupos de Colombia directamente en la base
  await pool.query(`INSERT INTO portfolios (name, slug, plan_region, launch_offer)
    SELECT 'Cupo ' || g, 'cupo-co-' || g, 'co', TRUE FROM generate_series(1, 99) g`);
  const mk = (slug, extra) => call(SUPER, 'POST', '/api/super/portfolios', { name: slug, slug, bre_b_key: '@x', whatsapp_number: '3001112233', ...extra });
  // El cupo 100 entra; el 101 no
  let r = await mk('cupo-co-100', { plan_region: 'co', launch_offer: true, plan_started_at: '2026-12-01' });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await mk('cupo-co-101', { plan_region: 'co', launch_offer: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /100 cupos/);
  // Sin oferta sí se crea, y otros países tienen sus propios 100 cupos
  r = await mk('cupo-co-101', { plan_region: 'co', launch_offer: false });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  r = await mk('cupo-intl-1', { plan_region: 'intl', launch_offer: true });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  // Editar no puede meter una tienda más en la oferta de Colombia, pero sí guardar otros cambios de una que ya la tiene
  const id101 = await one(`SELECT id FROM portfolios WHERE slug = 'cupo-co-101'`);
  assert.equal((await call(SUPER, 'PUT', '/api/super/portfolios/' + id101, { launch_offer: true })).status, 400);
  const id100 = await one(`SELECT id FROM portfolios WHERE slug = 'cupo-co-100'`);
  assert.equal((await call(SUPER, 'PUT', '/api/super/portfolios/' + id100, { name: 'Cupo cien' })).status, 200);
  // Datos inválidos
  assert.equal((await mk('cupo-mal', { plan_region: 'mx' })).status, 400);
  assert.equal((await mk('cupo-mal', { plan_started_at: 'mañana' })).status, 400);
  // El listado trae los campos del plan
  const list = (await call(SUPER, 'GET', '/api/super/portfolios')).body;
  const p100 = list.find(p => p.slug === 'cupo-co-100');
  assert.deepEqual([p100.plan_region, p100.launch_offer, p100.plan_started_at, p100.name], ['co', true, '2026-12-01', 'Cupo cien']);
  await pool.query(`DELETE FROM settings WHERE portfolio_id IN (SELECT id FROM portfolios WHERE slug LIKE 'cupo-%')`);
  await pool.query(`DELETE FROM portfolios WHERE slug LIKE 'cupo-%'`);
});

test('robots.txt: tuliveshop.com se indexa y app.tuliveshop.com no', async () => {
  const { request } = await import('node:http');
  const get = (host) => new Promise((ok, ko) => {
    request({ host: 'localhost', port: PORT, path: '/robots.txt', headers: { Host: host } }, (r) => {
      let b = ''; r.on('data', d => b += d); r.on('end', () => ok({ status: r.statusCode, type: r.headers['content-type'], body: b }));
    }).on('error', ko).end();
  });
  const pub = await get('tuliveshop.com');
  assert.equal(pub.status, 200);
  assert.match(pub.type, /text\/plain/);
  assert.match(pub.body, /Allow: \//);
  assert.doesNotMatch(pub.body, /Disallow: \/\n/);
  assert.match(pub.body, /Sitemap: https:\/\/tuliveshop\.com\/sitemap\.xml/);
  const www = await get('www.tuliveshop.com');
  assert.doesNotMatch(www.body, /Disallow: \/\n/);
  const app = await get('app.tuliveshop.com');
  assert.match(app.body, /Disallow: \/\n/);
});

test('las páginas se revalidan siempre: tras publicar no se queda la versión vieja en el navegador', async () => {
  for (const p of ['/', '/?t=demo', '/admin.html', '/legal', '/landing.js']) {
    const r = await fetch(B + p);
    assert.equal(r.headers.get('cache-control'), 'no-cache', p);
  }
});

test('fechas automáticas en hora de Colombia (no UTC): lo de la noche no pasa al día siguiente', async () => {
  for (const [t, c] of [['payments', 'payment_date'], ['goal_payments', 'payment_date'], ['donations', 'donation_date'], ['order_discounts', 'discount_date']]) {
    const def = await one(`SELECT column_default FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, [t, c]);
    assert.match(String(def), /America\/Bogota/, `${t}.${c}`);
  }
  // Simula una base en UTC a las 11 p. m. de Colombia (04:00 UTC del día siguiente)
  const client = await pool.connect();
  try {
    await client.query(`SET TIME ZONE 'UTC'`);
    const d = await client.query(`SELECT (TIMESTAMPTZ '2026-12-05 04:00:00+00' AT TIME ZONE 'America/Bogota')::date::text AS d`);
    assert.equal(d.rows[0].d, '2026-12-04');
  } finally { client.release(); }
});
