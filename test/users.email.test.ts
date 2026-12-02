import './helpers/env.js';
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { resetDatabase, truncateAll, pool } from './helpers/db.js';
import { startApp } from './helpers/app.js';
import { createAdmin, createClient, createPortfolio } from './helpers/factories.js';

/**
 * Modelo de correo (igual a producción): único entre administradores,
 * libre entre clientes (un cliente tiene una fila por tienda con el mismo correo).
 */
let app: Awaited<ReturnType<typeof startApp>>;
before(async () => { await resetDatabase(); app = await startApp(); });
after(async () => { await app.close(); await pool.end(); });
beforeEach(truncateAll);

const pgCode = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return e.code as string; } };

describe('restricción de correo en users', () => {
  it('dos administradores no pueden compartir correo (también admin + super_admin)', async () => {
    await createAdmin({ email: 'jefe@a.test', password: 'secreta123' });
    assert.equal(await pgCode(createAdmin({ email: 'jefe@a.test', password: 'otra-clave' })), '23505');
    assert.equal(await pgCode(createAdmin({ email: 'jefe@a.test', password: 'otra-clave', role: 'super_admin' })), '23505');
  });

  it('un cliente repite su correo en varias tiendas, y puede coincidir con el de un admin', async () => {
    const a = await createPortfolio('tienda-a');
    const b = await createPortfolio('tienda-b');
    await createAdmin({ email: 'ana@a.test', password: 'secreta123', portfolioId: a.id });
    await createClient({ portfolioId: a.id, whatsapp: '573001112233', pin: '482915', email: 'ana@a.test' });
    await createClient({ portfolioId: b.id, whatsapp: '573001112233', pin: '482915', email: 'ana@a.test' });
    await createClient({ portfolioId: a.id, whatsapp: '573009998877', pin: '739261', email: 'ana@a.test' });   // familia con un correo
    const { rows: [r] } = await pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE email='ana@a.test'`);
    assert.equal(r.n, 4);
  });

  it('registro en dos tiendas a la vez con el mismo correo', async () => {
    await createPortfolio('tienda-a');
    await createPortfolio('tienda-b');
    const r = await app.post('/api/auth/client/register', {
      name: 'Ana Pérez', whatsapp: '573001112233', email: 'Ana@A.test', pin: '482915', portfolios: ['tienda-a', 'tienda-b'],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.stores.map((s: any) => s.slug), ['tienda-a', 'tienda-b']);
    const { rows } = await pool.query(`SELECT email FROM users WHERE whatsapp='573001112233'`);
    assert.deepEqual(rows.map(x => x.email), ['ana@a.test', 'ana@a.test']);
  });

  it('login de admin no distingue mayúsculas aunque el correo se haya guardado con ellas', async () => {
    await pool.query(
      `INSERT INTO users (role, email, password_hash, name, status) VALUES ('admin', 'Jefe@A.test', $1, 'Jefe', 'Activo')`,
      [await bcrypt.hash('secreta123', 4)]);
    const r = await app.post('/api/auth/admin/login', { email: 'jefe@a.test', password: 'secreta123' });
    assert.equal(r.status, 200);
  });
});

describe('npm run seed contra el índice parcial de producción', () => {
  const runSeed = (extra: Record<string, string> = {}) => spawnSync(
    process.execPath, ['--import', 'tsx', 'src/seed.ts'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,   // DATABASE_URL ya apunta a la base de pruebas (helpers/env.ts)
        SEED_SUPER_EMAIL: 'root@a.test', SEED_ADMIN_EMAIL: 'admin@a.test',
        SEED_BREB_KEY: '3000000000', SEED_WHATSAPP: '+573000000000',
        SEED_SUPER_PASSWORD: 'super-clave-1', SEED_ADMIN_PASSWORD: 'admin-clave-1',
        ...extra,
      },
    });

  it('crea tienda, super admin, admin y settings; repetirlo no pisa contraseñas', async () => {
    const first = runSeed();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Super Admin creado/);

    const second = runSeed({ SEED_SUPER_PASSWORD: 'cambiada-2', SEED_ADMIN_PASSWORD: 'cambiada-2' });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /ya existía \(contraseña intacta\): root@a\.test/);

    const { rows } = await pool.query(`SELECT email, role FROM users ORDER BY role`);
    assert.deepEqual(rows, [{ email: 'admin@a.test', role: 'admin' }, { email: 'root@a.test', role: 'super_admin' }]);
    assert.equal((await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'admin-clave-1' })).status, 200);
    const { rows: [s] } = await pool.query(`SELECT COUNT(*)::int AS n FROM settings`);
    assert.equal(s.n, 3);
  });
});

describe('db/schema.sql al arrancar', () => {
  it('no se ejecuta sobre una base existente (producción): no recrea índices ni falla', async () => {
    const { ensureSchema } = await import('../src/schema.js');
    await pool.query('DROP INDEX base_orders_portfolio_idx');   // simula una base que no tiene los índices "base_*"
    const before = (await pool.query(`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE schemaname='public'`)).rows[0].n;
    await ensureSchema();
    await ensureSchema();   // idempotente
    const { rows } = await pool.query(`SELECT indexname FROM pg_indexes WHERE indexname='base_orders_portfolio_idx'`);
    assert.equal(rows.length, 0, 'db/schema.sql no debe aplicarse si ya existe la tabla users');
    const after = (await pool.query(`SELECT COUNT(*)::int AS n FROM pg_indexes WHERE schemaname='public'`)).rows[0].n;
    assert.equal(after, before);
  });
});
