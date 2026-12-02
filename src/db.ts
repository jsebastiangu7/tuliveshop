import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

// Si existe DATABASE_URL (nube) se usa esa; si no, las variables locales de tu PC
const useUrl = !!process.env.DATABASE_URL;
const needSsl = useUrl || process.env.DB_SSL === 'true';
// Verificación del certificado de la base:
//   DB_SSL_STRICT=true  → se verifica (protege contra que alguien intercepte la conexión). Con DB_CA_CERT
//                          (certificado de la autoridad en PEM) si el proveedor usa uno propio.
//   sin definir         → cifrada pero SIN verificar (comportamiento anterior; Render funciona así hoy).
// Actívalo primero en un entorno de prueba: si el certificado no valida, la app no podrá conectarse.
const strict = process.env.DB_SSL_STRICT === 'true';
const ssl = needSsl
  ? (strict ? { rejectUnauthorized: true, ...(process.env.DB_CA_CERT ? { ca: process.env.DB_CA_CERT.replace(/\\n/g, '\n') } : {}) } : { rejectUnauthorized: false })
  : undefined;
if (needSsl && !strict) console.warn('⚠ Conexión a la base cifrada pero sin verificar el certificado (define DB_SSL_STRICT=true para verificarlo).');

export const pool = new Pool(
  useUrl
    ? { connectionString: process.env.DATABASE_URL, ssl }
    : {
        user: process.env.DB_USER,
        host: process.env.DB_HOST,
        database: process.env.DB_NAME,
        password: process.env.DB_PASSWORD,
        port: Number(process.env.DB_PORT) || 5432,
        ssl,
      }
);

pool.on('error', (err) => console.error('❌ Error en PostgreSQL:', err));