import { pool } from '../db.js';

/** Cualquier cosa que pueda ejecutar consultas: el pool o un cliente dentro de una transacción */
export type Queryable = { query: (text: string, params?: any[]) => Promise<any> };

/** Pedidos que descuentan stock: todo lo no cancelado ni vencido (incluye pagados/enviados/entregados y bolsitas abiertas) */
async function consumedDirect(productId: string, db: Queryable): Promise<number> {
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(oi.quantity),0)::int AS q
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE oi.product_id = $1 AND o.status NOT IN ('canceled','expired')`, [productId]);
  return Number(r.q);
}

async function consumedViaKits(productId: string, db: Queryable): Promise<number> {
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(oi.quantity * kc.quantity),0)::int AS q
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN kit_components kc ON kc.kit_id = oi.kit_id
     WHERE kc.product_id = $1 AND o.status NOT IN ('canceled','expired')`, [productId]);
  return Number(r.q);
}

/** Stock realmente disponible para vender (fórmula de tu Administrador Emprendedor) */
export async function productAvailable(productId: string, db: Queryable = pool): Promise<number> {
  const { rows: [p] } = await db.query(`SELECT stock FROM products WHERE id = $1`, [productId]);
  if (!p) return 0;
  const d = await consumedDirect(productId, db);
  const k = await consumedViaKits(productId, db);
  return Math.max(0, Number(p.stock) - d - k);
}

/** Kits armables según componentes */
export async function kitAvailable(kitId: string, db: Queryable = pool): Promise<number> {
  const { rows: comps } = await db.query(
    `SELECT kc.product_id, kc.quantity FROM kit_components kc WHERE kc.kit_id = $1`, [kitId]);
  if (!comps.length) return 0;
  let min = Infinity;
  for (const c of comps) {
    const avail = await productAvailable(c.product_id, db);
    min = Math.min(min, Math.floor(avail / Math.max(1, Number(c.quantity))));
  }
  return Math.max(0, min === Infinity ? 0 : min);
}

/**
 * Bloquea las filas de producto involucradas hasta que termine la transacción.
 * Cualquier otra compra del mismo producto espera aquí, así nadie lee un stock
 * "disponible" que otro ya está tomando. Se bloquean en orden de id para evitar deadlocks.
 * Debe llamarse DENTRO de una transacción (BEGIN ... COMMIT).
 */
export async function lockProducts(db: Queryable, productIds: string[]): Promise<void> {
  const ids = [...new Set(productIds)].sort();
  if (!ids.length) return;
  await db.query(`SELECT id FROM products WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [ids]);
}

/** Ids de los productos que componen un kit */
export async function kitProductIds(kitId: string, db: Queryable = pool): Promise<string[]> {
  const { rows } = await db.query(`SELECT product_id FROM kit_components WHERE kit_id = $1`, [kitId]);
  return rows.map((r: any) => r.product_id);
}

/** Totales de una bolsita */
/**
 * Totales de una bolsita. total = productos − descuentos (lo que el cliente debe pagar);
 * subtotal = solo productos; discount = descuentos aplicados; paid = abonos (dinero recibido).
 */
export async function getOrderTotals(orderId: string, db: Queryable = pool) {
  const { rows: [t] } = await db.query(
    `SELECT COALESCE((SELECT SUM(price * quantity) FROM order_items WHERE order_id = $1), 0)::float AS subtotal,
            COALESCE((SELECT SUM(amount) FROM order_discounts WHERE order_id = $1), 0)::float AS discount`, [orderId]);
  const { rows: [p] } = await db.query(
    `SELECT COALESCE(SUM(amount),0)::float AS paid FROM payments WHERE order_id = $1`, [orderId]);
  const subtotal = Number(t.subtotal), discount = Number(t.discount), paid = Number(p.paid);
  const total = Math.max(0, subtotal - discount);
  return { subtotal, discount, total, paid, balance: Math.max(0, total - paid) };
}

export const money = (n: number) =>
  new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(n);

/** Crea la ficha de logística cuando un pedido queda Pagado (si no existe) */
export async function ensureShipmentFor(orderId: string, portfolioId: string, db: Queryable = pool): Promise<string | null> {
  const { rows: [ex] } = await db.query(`SELECT id FROM shipments WHERE order_id = $1`, [orderId]);
  if (ex) return ex.id;
  const { rows: [s] } = await db.query(
    `INSERT INTO shipments (portfolio_id, order_id, status) VALUES ($1, $2, 'por_enviar') RETURNING id`,
    [portfolioId, orderId]);
  return s?.id || null;
}

/* ═══════════ Bolsitas en borrador: vencimiento y límites ═══════════ */

/**
 * Vence TODAS las bolsitas en borrador cuyo plazo ya pasó (de cualquier cliente y tienda) y libera su stock.
 * Antes solo se vencían cuando el mismo cliente volvía a entrar: una bolsita abandonada bloqueaba el stock para siempre.
 * Se ejecuta cada minuto desde index.ts. Devuelve las tiendas afectadas (para avisar que cambió el stock).
 */
export async function expireStaleDrafts(db: Queryable = pool): Promise<string[]> {
  const { rows } = await db.query(
    `UPDATE orders SET status = 'expired', updated_at = NOW()
      WHERE status = 'draft' AND expires_at IS NOT NULL AND expires_at < NOW()
      RETURNING portfolio_id`);
  return [...new Set<string>(rows.map((r: any) => String(r.portfolio_id)))];
}

/** Horas que una bolsita en borrador aparta el stock sin abono (configurable por tienda: 1 a 48; por defecto 12). */
export const DEFAULT_HOLD_HOURS = 12;
/**
 * Unidades máximas de un mismo producto/kit que un cliente puede tener SIN PAGAR (por defecto 10).
 * Venta normal: de 1 a 10. Con «Vender al por mayor» (setting wholesale_enabled): cualquier número; 0 = sin límite.
 */
export const DEFAULT_MAX_QTY_PER_CLIENT = 10;
export const RETAIL_MAX_QTY = 10;

export const cleanHoldHours = (v: unknown) => Math.min(48, Math.max(1, Math.floor(Number(v)) || DEFAULT_HOLD_HOURS));
export const cleanMaxQty = (v: unknown) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(100000, n) : DEFAULT_MAX_QTY_PER_CLIENT;
};

/** Venta normal (sin «Vender al por mayor»): de 1 a 10; cualquier otro valor guardado (0 o más de 10) vuelve a 10. */
export const cleanRetailMaxQty = (v: unknown) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 ? Math.min(RETAIL_MAX_QTY, n) : RETAIL_MAX_QTY;
};

/** Reglas de bolsitas de una tienda (con sus valores por defecto si la tienda no las ha configurado). */
export async function draftRules(portfolioId: string, db: Queryable = pool) {
  const { rows } = await db.query(
    `SELECT key, value FROM settings WHERE portfolio_id = $1 AND key IN ('draft_hold_hours', 'max_qty_per_client', 'wholesale_enabled')`, [portfolioId]);
  const m: Record<string, string> = {};
  rows.forEach((r: any) => { m[r.key] = r.value; });
  const wholesale = m.wholesale_enabled === 'true';
  const stored = m.max_qty_per_client;
  return {
    holdHours: m.draft_hold_hours !== undefined ? cleanHoldHours(m.draft_hold_hours) : DEFAULT_HOLD_HOURS,
    wholesale,
    // Límite efectivo: al desactivar la venta al por mayor vuelve a máximo 10 (el valor guardado se conserva para cuando se reactive)
    maxQtyPerClient: stored === undefined ? DEFAULT_MAX_QTY_PER_CLIENT : wholesale ? cleanMaxQty(stored) : cleanRetailMaxQty(stored),
  };
}

/** Unidades de un producto o kit que el cliente tiene apartadas y aún sin pagar (bolsitas abiertas y vigentes). */
export async function clientUnpaidQty(clientId: string, productId: string | null, kitId: string | null, db: Queryable = pool): Promise<number> {
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(oi.quantity), 0)::int AS q
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.client_id = $1::uuid
        AND o.status IN ('draft', 'pending_confirm', 'apartada')
        AND NOT (o.status = 'draft' AND o.expires_at IS NOT NULL AND o.expires_at < NOW())
        AND oi.product_id IS NOT DISTINCT FROM $2::uuid AND oi.kit_id IS NOT DISTINCT FROM $3::uuid`,
    [clientId, productId, kitId]);
  return Number(r.q);
}
