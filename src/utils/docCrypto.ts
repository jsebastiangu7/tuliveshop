import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { pool } from '../db.js';

/**
 * Documentos de identidad (cédulas) cifrados en la base: AES-256-GCM con una clave derivada de ENCRYPTION_KEY.
 * Si se filtra la base (o una copia de seguridad), los documentos no se pueden leer sin la clave.
 *
 * ⚠ ENCRYPTION_KEY es OBLIGATORIA para guardar documentos y NO se puede perder ni cambiar:
 *   sin ella los documentos ya guardados son irrecuperables. Guárdala también fuera de Render.
 *
 * Formato: "TLSD1" (5 bytes) | iv (12) | etiqueta (16) | datos cifrados.
 * Los documentos antiguos (sin ese encabezado) se cifran al arrancar (encryptLegacyDocuments).
 */
const MAGIC = Buffer.from('TLSD1');
let cachedKey: { secret: string; key: Buffer } | null = null;

function key(): Buffer | null {
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret) return null;
  if (!cachedKey || cachedKey.secret !== secret) cachedKey = { secret, key: scryptSync(secret, 'tuliveshop-documents-v1', 32) };
  return cachedKey.key;
}

export const documentEncryptionReady = () => !!key();
export const isEncryptedDocument = (buf: Buffer) => buf.length > MAGIC.length && buf.subarray(0, MAGIC.length).equals(MAGIC);

export function encryptDocument(plain: Buffer): Buffer {
  const k = key();
  if (!k) throw new Error('No se puede guardar el documento: falta ENCRYPTION_KEY en el servidor (Render → Environment).');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

/** Devuelve el documento original. Los antiguos sin cifrar se devuelven tal cual. */
export function decryptDocument(stored: Buffer): Buffer {
  if (!isEncryptedDocument(stored)) return stored;
  const k = key();
  if (!k) throw new Error('Falta ENCRYPTION_KEY: no se puede leer el documento');
  const iv = stored.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = stored.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const d = createDecipheriv('aes-256-gcm', k, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(stored.subarray(MAGIC.length + 28)), d.final()]);
}

/** Al arrancar: cifra los documentos que quedaron guardados sin cifrar. */
export async function encryptLegacyDocuments(): Promise<void> {
  const { rows } = await pool.query(`SELECT id, data FROM admin_documents WHERE substring(data FROM 1 FOR 5) <> $1::bytea`, [MAGIC]);
  if (!rows.length) return;
  if (!documentEncryptionReady()) {
    console.error(`⚠ Hay ${rows.length} documento(s) de identidad SIN cifrar. Define ENCRYPTION_KEY en Render y reinicia para cifrarlos.`);
    return;
  }
  for (const r of rows) await pool.query(`UPDATE admin_documents SET data = $2 WHERE id = $1`, [r.id, encryptDocument(r.data)]);
  console.log(`🔒 ${rows.length} documento(s) de identidad cifrados.`);
}
