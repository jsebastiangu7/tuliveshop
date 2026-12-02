// Copia el esquema REAL de la base de producción a db/schema.prod.sql (solo estructura, sin datos de clientes).
// Requiere el cliente de PostgreSQL (pg_dump) de la misma versión o superior que el servidor.
// Uso:  DATABASE_URL="<External Database URL de Render>" npm run db:dump-schema
//   (en Windows PowerShell:  $env:DATABASE_URL="..."; npm run db:dump-schema)
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL: usa la "External Database URL" de tu base en Render.');
  process.exit(1);
}
const r = spawnSync('pg_dump', ['--schema-only', '--no-owner', '--no-privileges', '--no-comments', url], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (r.error) {
  console.error('No se encontró pg_dump. Instala el cliente de PostgreSQL (https://www.postgresql.org/download/).');
  process.exit(1);
}
if (r.status !== 0) { console.error(r.stderr); process.exit(r.status ?? 1); }
mkdirSync('db', { recursive: true });
writeFileSync('db/schema.prod.sql', `-- Esquema REAL de producción (pg_dump --schema-only), generado ${new Date().toISOString()}\n${r.stdout}`);
console.log('✔ db/schema.prod.sql creado. Revísalo y súbelo al repositorio (no contiene datos, solo estructura).');
