# Tu Live Shop

Servidor (Node + Express + PostgreSQL) y páginas del panel, la tienda y el superadministrador.

## Arrancar

```bash
npm install
cp .env.example .env   # completa DATABASE_URL, JWT_SECRET, SMTP_*
npm run dev
```

Al arrancar, el servidor crea las tablas que falten (`db/schema.sql`) y aplica los cambios incrementales
(`src/schema.ts`). Sobre una base existente no borra ni modifica nada.

## Base de datos

- `db/schema.sql`: esquema base **reconstruido a partir del código**. Con él, una base vacía queda lista para usar.
- `db/schema.prod.sql`: esquema **real** de producción. Para generarlo (solo estructura, sin datos):

  ```bash
  DATABASE_URL="<External Database URL de Render>" npm run db:dump-schema
  ```

  Requiere `pg_dump` (cliente de PostgreSQL). Súbelo al repositorio y repítelo cada vez que cambie el esquema.

## Pruebas

Necesitan una base PostgreSQL **vacía y desechable** (se borra al empezar; su nombre debe contener `test`):

```bash
TEST_DATABASE_URL=postgres://usuario:clave@localhost:5432/tuliveshop_test npm test
```

Cubren: que el esquema base sirve a todas las consultas del panel, abonos (doble aprobación y referencias
repetidas), vencimiento de bolsitas y límite por cliente, y aislamiento del tiempo real.
