import { readFile } from 'node:fs/promises';
import { pool } from '../../src/db.js';
import { ensureSchema } from '../../src/schema.js';
import { TEST_DB_NAME } from './env.js';

const BASELINE = new URL('../fixtures/baseline.sql', import.meta.url);

/** Borra y recrea el esquema: baseline.sql + ensureSchema() (lo mismo que hace el servidor al arrancar). */
export async function resetDatabase() {
  // Segunda barrera: se verifica contra la base a la que REALMENTE se conectó el pool
  const { rows: [r] } = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (!r || !r.db.toLowerCase().includes('test') || r.db !== TEST_DB_NAME) {
    throw new Error(`Abortado: conectado a "${r?.db}", se esperaba la base de pruebas "${TEST_DB_NAME}"`);
  }
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await pool.query(await readFile(BASELINE, 'utf8'));
  await ensureSchema();
}

/** Vacía los datos entre tests sin recrear el esquema. */
export async function truncateAll() {
  await pool.query('TRUNCATE settings, password_resets, client_invites, order_items, products, users, portfolios RESTART IDENTITY CASCADE');
}

export { pool };
