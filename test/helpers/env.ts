/**
 * Test environment. MUST be the first import of every test file: it runs before src/db.ts
 * creates the pool, and it fixes every variable so nothing from .env (dotenv never overrides
 * variables that are already set) can point the tests at production.
 */
const raw = process.env.TEST_DATABASE_URL;
if (!raw) {
  throw new Error('TEST_DATABASE_URL no está definida. Ej: postgresql://user:pass@localhost:5432/tuliveshop_test');
}
let url: URL;
try { url = new URL(raw); } catch { throw new Error('TEST_DATABASE_URL no es una URL válida'); }
const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
if (!dbName.toLowerCase().includes('test')) {
  throw new Error(`Abortado: la base "${dbName}" no contiene "test". Los tests BORRAN el esquema public.`);
}
// db.ts fuerza SSL cuando hay DATABASE_URL; un Postgres local normalmente no tiene SSL.
// Para una base remota, incluye ?sslmode=require en TEST_DATABASE_URL.
if (!url.searchParams.has('sslmode')) url.searchParams.set('sslmode', 'disable');

export const TEST_DB_NAME = dbName;
// Por defecto 587 sin SMTP_SECURE: ejercita el comportamiento que hoy usa producción (587 = sin TLS implícito).
// SMTP_TEST_PORT permite otro puerto (p. ej. 2587, sin root); entonces se fija SMTP_SECURE=false.
export const SMTP_PORT = Number(process.env.SMTP_TEST_PORT) || 587;
export const SMTP_USER = 'mailer@test.local';
export const SMTP_PASS = 'smtp-test-pass';
export const APP_URL = 'http://app.test.local';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: url.toString(),
  JWT_SECRET: 'test-jwt-secret',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: String(SMTP_PORT),
  SMTP_USER,
  SMTP_PASS,
  SMTP_FROM: 'Tu Live Shop <no-reply@test.local>',
  APP_URL: APP_URL + '/',   // con "/" final: auth.ts debe quitarlo
});
if (SMTP_PORT !== 587) process.env.SMTP_SECURE = 'false'; else delete process.env.SMTP_SECURE;
