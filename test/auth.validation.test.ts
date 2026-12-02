import './helpers/env.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDatabase, pool } from './helpers/db.js';
import { startApp } from './helpers/app.js';
import { createAdmin } from './helpers/factories.js';
import { validate } from '../src/middleware/validate.js';
import { adminLoginSchema, clientLoginSchema, clientRegisterSchema } from '../src/validations/auth.js';

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => {
  await resetDatabase();
  app = await startApp();
  // Usuario real: prueba que la validación corta ANTES de consultar credenciales
  await createAdmin({ email: 'admin@a.test', password: 'secreta123' });
});
after(async () => { await app.close(); await pool.end(); });

const expect400 = async (path: string, body: unknown, error: string, detail?: string) => {
  const r = await app.post(path, body);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error, error);
  assert.ok(Array.isArray(r.body.details) && r.body.details.length > 0);
  if (detail) assert.ok(r.body.details.includes(detail), `details: ${JSON.stringify(r.body.details)}`);
  assert.equal(r.body.token, undefined);
};

describe('validate(adminLoginSchema) en /admin/login', () => {
  it('correo inválido', () => expect400('/api/auth/admin/login', { email: 'no-es-correo', password: 'secreta123' }, 'Email inválido', 'email: Email inválido'));
  it('contraseña corta (aunque el correo exista)', () => expect400('/api/auth/admin/login', { email: 'admin@a.test', password: '12345' }, 'Mínimo 6 caracteres', 'password: Mínimo 6 caracteres'));
});

// Los mensajes por defecto de zod (sin texto propio en el esquema) cambian entre versiones:
// se valida el campo señalado, no el texto en inglés.
const fields = (details: string[]) => details.map(d => d.split(':')[0]);

describe('validate(adminLoginSchema): mensajes por defecto de zod', () => {
  it('contraseña de más de 128 caracteres', async () => {
    const r = await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 'x'.repeat(129) });
    assert.equal(r.status, 400);
    assert.deepEqual(fields(r.body.details), ['password']);
  });
  it('correo de más de 100 caracteres', async () => {
    const r = await app.post('/api/auth/admin/login', { email: 'a'.repeat(95) + '@a.test', password: 'secreta123' });
    assert.equal(r.status, 400);
  });
  it('cuerpo vacío: un detalle por campo', async () => {
    const r = await app.post('/api/auth/admin/login', {});
    assert.equal(r.status, 400);
    assert.deepEqual(fields(r.body.details), ['email', 'password']);
  });
  it('tipos incorrectos (no hay coerción)', async () => {
    const r = await app.post('/api/auth/admin/login', { email: 'admin@a.test', password: 12345678 });
    assert.equal(r.status, 400);
    assert.deepEqual(fields(r.body.details), ['password']);
    assert.match(r.body.error, /number/);
  });
});

describe('validate(clientLoginSchema) en /client/login', () => {
  it('WhatsApp de menos de 8 caracteres', () => expect400('/api/auth/client/login', { whatsapp: '3001234', pin: '482915' }, 'WhatsApp inválido', 'whatsapp: WhatsApp inválido'));
  it('PIN de menos de 4', () => expect400('/api/auth/client/login', { whatsapp: '573001112233', pin: '123' }, 'PIN inválido', 'pin: PIN inválido'));
  it('PIN de más de 8', () => expect400('/api/auth/client/login', { whatsapp: '573001112233', pin: '123456789' }, 'PIN inválido'));
  it('portfolio_slug de más de 50', async () => {
    const r = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '482915', portfolio_slug: 'x'.repeat(51) });
    assert.equal(r.status, 400);
    assert.match(r.body.details[0], /^portfolio_slug: /);
  });
  it('entrada válida pasa la validación (llega a la ruta → 401, no 400)', async () => {
    const r = await app.post('/api/auth/client/login', { whatsapp: '573001112233', pin: '482915' });
    assert.equal(r.status, 401);
  });
});

describe('validate() como middleware', () => {
  const run = (schema: Parameters<typeof validate>[0], body: unknown) => {
    const req: any = { body };
    const out: { status?: number; json?: any; next: boolean } = { next: false };
    const res: any = { status(c: number) { out.status = c; return this; }, json(j: any) { out.json = j; return this; } };
    validate(schema)(req, res, () => { out.next = true; });
    return { req, out };
  };

  it('reemplaza req.body por los datos parseados: elimina campos desconocidos', () => {
    const { req, out } = run(adminLoginSchema, { email: 'a@a.test', password: 'secreta123', role: 'super_admin' });
    assert.equal(out.next, true);
    assert.deepEqual(req.body, { email: 'a@a.test', password: 'secreta123' });
  });

  it('aplica transformaciones (trim) del esquema de registro', () => {
    const { req, out } = run(clientRegisterSchema, { name: '  Ana  ', whatsapp: '573001112233', email: ' ana@a.test ', pin: '482915', portfolio_slug: 'tienda-a' });
    assert.equal(out.next, true);
    assert.equal(req.body.name, 'Ana');
    assert.equal(req.body.email, 'ana@a.test');
  });

  it('el refine de registro exige al menos una tienda', () => {
    const { out } = run(clientRegisterSchema, { name: 'Ana', whatsapp: '573001112233', email: 'ana@a.test', pin: '482915' });
    assert.equal(out.next, false);
    assert.equal(out.status, 400);
    assert.deepEqual(out.json, { error: 'Elige al menos una tienda', details: ['portfolios: Elige al menos una tienda'] });
  });

  it('cuerpo undefined → 400 "Required" sin lanzar', () => {
    const { out } = run(clientLoginSchema, undefined);
    assert.equal(out.status, 400);
    assert.equal(out.next, false);
  });
});
