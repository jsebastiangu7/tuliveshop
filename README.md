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
| `DATABASE_URL` | Sí (o `DB_*`) | Cadena de conexión de PostgreSQL. Si está definida, se usa siempre con SSL. |
| `DB_SSL_STRICT` | No | `true` verifica el certificado de la base (recomendado; Neon usa certificados públicos). Sin definir: cifrada pero sin verificar. `DB_CA_CERT` (PEM) si el proveedor usa una autoridad propia. |
| `ENCRYPTION_KEY` | Para documentos | Cifra las cédulas de los administradores (AES-256-GCM). Sin ella no se aceptan documentos nuevos. **No la pierdas ni la cambies**: los documentos guardados serían irrecuperables. |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Si no hay `DATABASE_URL` | Conexión local por partes. `DB_PORT` por defecto 5432. |
| `DB_SSL` | No | `true` para usar SSL con las variables `DB_*`. |
| `JWT_SECRET` | Sí | Firma los tokens de sesión (admin 7 días, cliente 30 días). Usa un valor largo y aleatorio. Cambiar contraseña/PIN, restablecer el acceso o inactivar a un usuario cierra todas sus sesiones (`users.token_version`). |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` | Para recuperar acceso | Sin ellas, `/api/auth/admin/forgot-password` y `/api/auth/client/forgot-pin` responden 503. |
| `SMTP_PORT` | No | Por defecto 465. |
| `SMTP_SECURE` | No | `true` = TLS implícito (465); `false` = conexión en claro con STARTTLS si el servidor lo ofrece (587, 2525…). Si no se define: TLS implícito en todo puerto salvo 587 (comportamiento anterior). |
| `SMTP_FROM` | No | Remitente. Por defecto `SMTP_USER`. |
| `APP_URL` | No | URL pública para los enlaces de recuperación (`<APP_URL>/reset.html?k=admin&t=...`). Por defecto `https://app.tuliveshop.com`. No se toma del header `Host`. |
| `CLIENT_URL` | No | Origen permitido por CORS y socket.io. Por defecto `http://localhost:3000`. |
| `PORT` | No | Puerto HTTP. Por defecto 3001. |
| `NODE_ENV` | No | `production` activa la cookie `Secure`. |

## Base de datos

La base de producción está en **Neon**.

- **`db/schema.sql`:** tablas base (`portfolios`, `users`, `products`, `orders`, `payments`…). Se aplica **solo en una base
  vacía**: al arrancar, `src/schema.ts` lo ejecuta si no existe la tabla `users`. En producción no se ejecuta,
  así que no toca nada. Los índices de `users` tienen los mismos nombres y definiciones que producción.
- **`src/schema.ts` (`ensureSchema`):** cambios incrementales e idempotentes. Corre en cada arranque.
- **`db/schema.prod.sql`:** esquema **real** de producción (solo estructura, sin datos). Para generarlo hace falta `pg_dump`.
  Usa la cadena de conexión de Neon (Connection Details):

  ```bash
  DATABASE_URL="postgresql://...neon.tech/..." npm run db:dump-schema
  ```

**Modelo de correo:** único solo entre administradores (`users_email_admin_unique`); un cliente tiene una fila
por tienda con el mismo correo.

Para una instalación nueva: arranca el servidor una vez (crea todo) y luego ejecuta `npm run seed` (variables `SEED_*` en `src/seed.ts`).

## Tests

Tests de integración con `node:test` + `tsx` contra un PostgreSQL real y un servidor SMTP local (`smtp-server`). Cubren:

- **Autenticación (`test/auth.*.test.ts`):** login de admin y cliente, validación Zod y recuperación de acceso por correo.
- **Correo (`test/users.email.test.ts`):** modelo de correo de `users` y `npm run seed`.
- **Servidor completo (`test/integration.test.mjs`):** arranca el servidor real y cubre el esquema base frente a las consultas
  del panel, los abonos (doble aprobación y referencias repetidas), el vencimiento de bolsitas, el límite por cliente
  y el aislamiento del tiempo real (socket.io).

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
