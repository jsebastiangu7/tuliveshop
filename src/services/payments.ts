import type { Queryable } from './inventory.js';

/**
 * Referencias de transacción repetidas.
 * Un comprobante reutilizado (o editado) suele traer la misma referencia que otro ya registrado,
 * así que antes de guardar un abono se busca esa referencia en todos los abonos de la tienda.
 * La comparación usa solo letras y números, sin mayúsculas: "ABC-123", "abc 123" y "Abc.123" son la misma referencia.
 */
export const normRef = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^0-9a-z]/g, '');

/** Mínimo de letras o números de una referencia (una de "0" o "na" no identifica ninguna transacción). */
const MIN_REF_LEN = 4;

/**
 * Referencias que PUEDEN repetirse en varios abonos (no son de una transacción bancaria única).
 * Regla del negocio: solo «PANDALA KAWAII». Se comparan como normRef (sin espacios ni mayúsculas).
 */
const REPEATABLE_REFERENCES = new Set(['PANDALA KAWAII'].map(normRef));
export const isRepeatableReference = (v: unknown) => REPEATABLE_REFERENCES.has(normRef(v));

/** La referencia es OBLIGATORIA en todo abono que se registre o apruebe. Devuelve el error, o null si es válida. */
export function referenceError(v: unknown): string | null {
  return normRef(v).length < MIN_REF_LEN
    ? 'La referencia de la transacción es obligatoria (mínimo 4 letras o números). Cópiala de la app del banco, no del comprobante.'
    : null;
}

/**
 * Serializa el registro de abonos de una tienda hasta que termine la transacción:
 * dos abonos con la misma referencia enviados a la vez no pueden pasar ambos la verificación.
 * Debe llamarse DENTRO de una transacción (BEGIN ... COMMIT).
 */
export async function lockPortfolioPayments(db: Queryable, portfolioId: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('payments:' || $1::text))`, [portfolioId]);
}

/** Si la referencia ya está en otro abono de la tienda, devuelve el número del pedido donde está. */
export async function findDuplicateReference(
  db: Queryable, portfolioId: string, reference: unknown, excludePaymentId: string | null = null,
): Promise<string | null> {
  const ref = normRef(reference);
  if (ref.length < MIN_REF_LEN || isRepeatableReference(ref)) return null;   // «PANDALA KAWAII» puede repetirse
  const { rows: [r] } = await db.query(
    `SELECT o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
      WHERE p.portfolio_id = $1::uuid
        AND regexp_replace(lower(coalesce(p.reference, '')), '[^0-9a-z]', '', 'g') = $2   -- mismo criterio que normRef (índice en schema.ts)
        AND ($3::uuid IS NULL OR p.id <> $3::uuid)
      ORDER BY p.created_at LIMIT 1`,
    [portfolioId, ref, excludePaymentId]);
  return r ? String(r.order_number) : null;
}

/** Respuesta 409 que el panel muestra como advertencia (puede confirmar y registrar de todos modos). */
export const duplicateReferenceBody = (orderNumber: string) => ({
  code: 'DUP_REFERENCE',
  order_number: orderNumber,
  error: `Referencia ya existe en un pedido: ${orderNumber}`,
});
