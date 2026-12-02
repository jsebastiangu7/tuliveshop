# Tu Live Shop · servidor

API Express + PostgreSQL en TypeScript (ESM), ejecutada con `tsx`. Sirve también el front estático de `public/`.

## Requisitos

- Node.js 22 o superior
- PostgreSQL 13 o superior (usa `gen_random_uuid()` nativo)

```bash
npm install
```

```bash
npm run dev
```

## Variables de entorno

Se leen de `.env` (ver `.env.example`). **Nunca subas `.env` a Git.**

| Variable | Obligatoria | Descripción |
|---|---|---|
| `DATABASE_URL` | Sí (o `DB_*`) | Cadena de conexión de PostgreSQL. Si está definida, se usa siempre con SSL (`rejectUnauthorized: false`). |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Si no hay `DATABASE_URL` | Conexión local por partes. `DB_PORT` por defecto 5432. |
| `DB_SSL` | No | `true` para usar SSL con las variables `DB_*`. |
| `JWT_SECRET` | Sí | Firma los tokens de sesión (admin 7 días, cliente 30 días). Usa un valor largo y aleatorio. |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` | Para recuperar acceso | Sin ellas, `/api/auth/admin/forgot-password` y `/api/auth/client/forgot-pin` responden 503. |
| `SMTP_PORT` | No | Por defecto 465. |
| `SMTP_SECURE` | No | `true` = TLS implícito (465); `false` = conexión en claro con STARTTLS si el servidor lo ofrece (587, 2525…). Si no se define: TLS implícito en todo puerto salvo 587 (comportamiento anterior). |
| `SMTP_FROM` | No | Remitente. Por defecto `SMTP_USER`. |
| `APP_URL` | No | URL pública para los enlaces de recuperación (`<APP_URL>/reset.html?k=admin&t=...`). Por defecto `https://app.tuliveshop.com`. No se toma del header `Host`. |
| `CLIENT_URL` | No | Origen permitido por CORS y socket.io. Por defecto `http://localhost:3000`. |
| `PORT` | No | Puerto HTTP. Por defecto 3001. |
| `NODE_ENV` | No | `production` activa la cookie `Secure`. |

## Base de datos

`src/schema.ts` (`ensureSchema`, se ejecuta al arrancar) solo aplica cambios sobre tablas existentes.
Las tablas base (`portfolios`, `users`, `products`, `order_items`) están en
[`test/fixtures/baseline.sql`](test/fixtures/baseline.sql). Para una base nueva:

```bash
psql "$DATABASE_URL" -f test/fixtures/baseline.sql
```

Luego arranca el servidor (crea el resto) y ejecuta `npm run seed` (ver variables `SEED_*` en `src/seed.ts`).

## Tests

Tests de integración con `node:test` + `tsx` contra un PostgreSQL real y un servidor SMTP local (`smtp-server`).
Cubren `src/routes/auth.ts`: login de admin y cliente, validación Zod (`src/middleware/validate.ts`,
`src/validations/auth.ts`) y recuperación de acceso por correo.

**Los tests BORRAN y recrean el esquema `public`** de la base indicada. Por eso exigen `TEST_DATABASE_URL`
y abortan si el nombre de la base no contiene `test`. Ignoran `DATABASE_URL`, `SMTP_*` y demás valores de `.env`.

1. Crea una base de pruebas (el usuario debe ser dueño de la base):

   ```bash
   createdb tuliveshop_test
   ```

2. Ejecuta:

   ```bash
   TEST_DATABASE_URL=postgresql://usuario:clave@localhost:5432/tuliveshop_test npm test
   ```

   Si la URL no trae `sslmode`, se agrega `sslmode=disable` (Postgres local). Para una base remota usa `?sslmode=require`.

Notas:

- El SMTP de pruebas escucha por defecto en `127.0.0.1:587` (sin STARTTLS, `allowInsecureAuth`) y sin
  `SMTP_SECURE`, igual que producción. En Linux un usuario sin root no puede abrir puertos < 1024; en ese caso usa
  otro puerto (las pruebas fijan `SMTP_SECURE=false`):

  ```bash
  TEST_DATABASE_URL=postgresql://usuario:clave@localhost:5432/tuliveshop_test SMTP_TEST_PORT=2587 npm test
  ```
- Los archivos corren en serie (`--test-concurrency=1`) porque comparten la base.
- Verificación de tipos (incluye los tests):

  ```bash
  npx tsc --noEmit -p .
  ```
