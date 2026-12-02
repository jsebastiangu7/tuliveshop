import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/** Importa test/helpers/env.ts en un proceso aparte con la URL dada (no toca ninguna base). */
function loadEnv(url: string | undefined) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (url === undefined) delete env.TEST_DATABASE_URL; else env.TEST_DATABASE_URL = url;
  return spawnSync(process.execPath, ['--import', 'tsx', '-e', `await import(${JSON.stringify(new URL('./helpers/env.ts', import.meta.url).href)})`], { env, encoding: 'utf8' });
}

describe('protección de TEST_DATABASE_URL', () => {
  it('aborta si no está definida', () => {
    const r = loadEnv(undefined);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /TEST_DATABASE_URL no está definida/);
  });
  it('aborta si el nombre de la base no contiene "test"', () => {
    const r = loadEnv('postgresql://u:p@localhost:5432/tuliveshop_prod');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /no contiene "test"/);
  });
  it('acepta una base de pruebas', () => {
    const r = loadEnv('postgresql://u:p@localhost:5432/tuliveshop_test');
    assert.equal(r.status, 0, r.stderr);
  });
});
