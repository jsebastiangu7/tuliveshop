import { Router } from 'express';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes, createHash } from 'node:crypto';
import { pool } from '../db.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import type { AuthRequest } from '../middleware/auth.js';
import { productAvailable, kitAvailable, lockProducts, kitProductIds, getOrderTotals, ensureShipmentFor, draftRules, cleanHoldHours, cleanMaxQty, RETAIL_MAX_QTY } from '../services/inventory.js';
import { emitStore } from '../realtime.js';
import { lockPortfolioPayments, findDuplicateReference, duplicateReferenceBody, normRef, referenceError } from '../services/payments.js';
import { decrypt } from '../utils/encryption.js';
import { mediaConfigured, mediaBase, signMediaToken, cleanImageUrl } from '../utils/media.js';
import { nextOrderNumber, withOrderNumber } from './orders.js';

const router = Router();

// Todas las rutas de este archivo exigen sesión de administrador
router.use(authenticate, requireRole('admin', 'super_admin'));

const pfOf = (req: AuthRequest) => req.user!.portfolio_id as string;
const stockStatus = (available: number, minStock: number) =>
  available <= 0 ? 'AGOTADO' : available <= Math.max(2, Number(minStock) || 0) ? 'REPOSICIÓN' : 'EN STOCK';

async function availabilityMap(pf: string): Promise<Map<string, number>> {
  const { rows: prods } = await pool.query(`SELECT id, stock::int AS stock FROM products WHERE portfolio_id=$1`, [pf]);
  const { rows: resD } = await pool.query(`SELECT oi.product_id AS pid, SUM(oi.quantity)::int AS q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired') AND oi.product_id IS NOT NULL GROUP BY 1`, [pf]);
  const { rows: resK } = await pool.query(`SELECT kc.product_id AS pid, SUM(oi.quantity * kc.quantity)::int AS q FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN kit_components kc ON kc.kit_id = oi.kit_id WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired') GROUP BY 1`, [pf]);
  const rd = new Map(resD.map(r => [r.pid, Number(r.q)]));
  const rk = new Map(resK.map(r => [r.pid, Number(r.q)]));
  const m = new Map<string, number>();
  for (const p of prods) m.set(p.id, Math.max(0, p.stock - (rd.get(p.id) || 0) - (rk.get(p.id) || 0)));
  return m;
}

/* ─────────────── Dashboard ─────────────── */
router.get('/dashboard', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [v] } = await pool.query(`SELECT COALESCE(SUM(t.total),0) AS ventas FROM orders o JOIN order_net_totals t ON t.order_id = o.id WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired')`, [pf]);
    const { rows: [p] } = await pool.query(`SELECT COALESCE(SUM(pa.amount),0) AS abonos FROM payments pa JOIN orders o ON o.id = pa.order_id WHERE o.portfolio_id=$1 AND o.status <> 'canceled'`, [pf]);
    const { rows: [ab] } = await pool.query(`SELECT COUNT(*)::int AS n FROM orders WHERE portfolio_id=$1 AND status IN ('draft','pending_confirm','apartada','shipped')`, [pf]);
    const { rows: [rep] } = await pool.query(`SELECT COUNT(*)::int AS n FROM payment_reports WHERE portfolio_id=$1 AND status='pending'`, [pf]);
    const { rows: [lg] } = await pool.query(`SELECT COUNT(*) FILTER (WHERE status IN ('por_enviar','guardado'))::int AS por_enviar, COUNT(*) FILTER (WHERE status = 'enviado')::int AS enviados FROM shipments WHERE portfolio_id=$1`, [pf]);
    const avail = await availabilityMap(pf);
    const { rows: prods } = await pool.query(`SELECT id, min_stock FROM products WHERE portfolio_id=$1`, [pf]);
    let low = 0;
    for (const pr of prods) if ((avail.get(pr.id) ?? 0) <= Math.max(2, Number(pr.min_stock) || 0)) low++;
    res.json({ ventas: Number(v.ventas), abonos: Number(p.abonos), saldo: Math.max(0, Number(v.ventas) - Number(p.abonos)), abiertos: ab.n, pendientes: rep.n, stockBajo: low, logistica: lg });
  } catch (e: any) { console.error('Dashboard error:', e); serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Panel del dueño: resumen por rango de fechas ─────────────── */
const TZ = `America/Bogota`;
const isDay = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const bogotaToday = () => new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10);
function rangeOf(req: AuthRequest): { from: string; to: string } | null {
  const t = bogotaToday();
  const from = req.query.from ? String(req.query.from) : t.slice(0, 8) + '01';
  const to = req.query.to ? String(req.query.to) : t;
  if (!isDay(from) || !isDay(to) || from > to) return null;
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3700) return null;
  return { from, to };
}

async function saleLines(pf: string, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date::text AS d, o.id AS oid, o.client_id, u.name AS client_name,
            oi.quantity::int AS qty, (oi.price*oi.quantity)::float AS venta,
            (COALESCE(p.cost, (SELECT SUM(kc.quantity*pp.cost) FROM kit_components kc JOIN products pp ON pp.id=kc.product_id WHERE kc.kit_id=oi.kit_id), 0) * oi.quantity)::float AS costo,
            COALESCE(p.name, k.name, 'Sin nombre') AS producto, CASE WHEN oi.kit_id IS NOT NULL THEN 'Kits' ELSE COALESCE(c.name, 'Sin categoría') END AS categoria
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN users u ON u.id = o.client_id
     LEFT JOIN products p ON p.id = oi.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN kits k ON k.id = oi.kit_id
     WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired')
       AND (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3
     UNION ALL
     -- Descuentos / notas crédito: restan a las ventas el día que se aplican (no son dinero cobrado)
     SELECT d.discount_date::text AS d, o.id AS oid, o.client_id, u.name AS client_name, 0 AS qty, (-d.amount)::float AS venta, 0::float AS costo,
            'Descuento aplicado' AS producto, 'Descuentos' AS categoria
     FROM order_discounts d JOIN orders o ON o.id = d.order_id LEFT JOIN users u ON u.id = o.client_id
     WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired') AND d.discount_date BETWEEN $2 AND $3`, [pf, from, to]);
  return rows;
}
async function payRows(pf: string, from: string, to: string) {
  const { rows } = await pool.query(
    `SELECT pa.payment_date::text AS d, pa.amount::float AS amount, COALESCE(pa.method,'Otro') AS method
     FROM payments pa JOIN orders o ON o.id = pa.order_id
     WHERE o.portfolio_id = $1 AND o.status <> 'canceled' AND pa.payment_date BETWEEN $2 AND $3`, [pf, from, to]);
  return rows;
}
async function rangeKpis(pf: string, from: string, to: string) {
  const [lines, pays] = await Promise.all([saleLines(pf, from, to), payRows(pf, from, to)]);
  const ventas = lines.reduce((a, r) => a + r.venta, 0), costo = lines.reduce((a, r) => a + r.costo, 0);
  const pedidos = new Set(lines.map(r => r.oid)).size;
  const cobrado = pays.reduce((a, r) => a + r.amount, 0);
  return { lines, pays, k: { ventas, costo, utilidad: ventas - costo, margen: ventas > 0 ? (ventas - costo) / ventas * 100 : 0, unidades: lines.reduce((a, r) => a + r.qty, 0), pedidos, ticket: pedidos ? ventas / pedidos : 0, cobrado, clientesActivos: new Set(lines.map(r => r.client_id).filter(Boolean)).size } };
}
function topBy(lines: any[], key: string, label: string, n: number) {
  const m = new Map<string, { label: string; venta: number; qty: number }>();
  for (const r of lines) { const k = String(r[key] ?? ''); const o = m.get(k) || { label: String(r[label] ?? 'Sin nombre'), venta: 0, qty: 0 }; o.venta += r.venta; o.qty += r.qty; m.set(k, o); }
  return [...m.values()].sort((a, b) => b.venta - a.venta).slice(0, n);
}

router.get('/overview', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const rg = rangeOf(req);
    if (!rg) return res.status(400).json({ error: 'Rango de fechas inválido' });
    const { from, to } = rg;
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    const prevTo = addDays(from, -1), prevFrom = addDays(from, -days);

    const [cur, prev] = await Promise.all([rangeKpis(pf, from, to), rangeKpis(pf, prevFrom, prevTo)]);

    // Serie temporal: por día (≤ 62 días), por mes (≤ 36 meses) o por año
    const unit = days <= 62 ? 'd' : days <= 1100 ? 'm' : 'y';
    const keyOf = (d: string) => unit === 'd' ? d : unit === 'm' ? d.slice(0, 7) : d.slice(0, 4);
    const keys: string[] = [];
    if (unit === 'd') for (let i = 0; i < days; i++) keys.push(addDays(from, i));
    else if (unit === 'm') { let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7)); const ey = Number(to.slice(0, 4)), em = Number(to.slice(5, 7)); while (y < ey || (y === ey && m <= em)) { keys.push(y + '-' + String(m).padStart(2, '0')); m++; if (m > 12) { m = 1; y++; } } }
    else for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) keys.push(String(y));
    const sm = new Map(keys.map(k => [k, { ventas: 0, cobrado: 0 }]));
    cur.lines.forEach(r => { const o = sm.get(keyOf(r.d)); if (o) o.ventas += r.venta; });
    cur.pays.forEach(r => { const o = sm.get(keyOf(r.d)); if (o) o.cobrado += r.amount; });
    const series = { unit, labels: keys, ventas: keys.map(k => sm.get(k)!.ventas), cobrado: keys.map(k => sm.get(k)!.cobrado) };

    const { rows: byStatus } = await pool.query(
      `SELECT o.status, COUNT(*)::int AS n, COALESCE(SUM(t.total),0)::float AS total
       FROM orders o LEFT JOIN (SELECT order_id, total FROM order_net_totals) t ON t.order_id = o.id
       WHERE o.portfolio_id = $1 AND (o.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 GROUP BY o.status`, [pf, from, to]);
    const { rows: [nc] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM users WHERE role='client' AND portfolio_id=$1 AND (created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3`, [pf, from, to]);
    const byMethodMap = new Map<string, number>();
    cur.pays.forEach(r => byMethodMap.set(r.method, (byMethodMap.get(r.method) || 0) + r.amount));
    const catMap = new Map<string, number>();
    cur.lines.filter(r => r.categoria !== 'Descuentos').forEach(r => catMap.set(r.categoria, (catMap.get(r.categoria) || 0) + r.venta));

    // Cartera por cobrar (foto de hoy, no depende del rango)
    const { rows: open } = await pool.query(
      `SELECT o.id, o.order_number, o.status, u.name AS client_name,
              ((now() AT TIME ZONE '${TZ}')::date - (o.created_at AT TIME ZONE '${TZ}')::date)::int AS age,
              t.total::float AS total, COALESCE(pa.paid,0)::float AS paid
       FROM orders o
       LEFT JOIN users u ON u.id = o.client_id
       JOIN (SELECT order_id, total FROM order_net_totals WHERE units > 0) t ON t.order_id = o.id
       LEFT JOIN (SELECT order_id, SUM(amount) AS paid FROM payments GROUP BY order_id) pa ON pa.order_id = o.id
       WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired') AND t.total > COALESCE(pa.paid,0)`, [pf]);
    const aging = [{ label: '0-7 días', v: 0 }, { label: '8-15 días', v: 0 }, { label: '16-30 días', v: 0 }, { label: 'Más de 30 días', v: 0 }];
    let porCobrar = 0;
    const debts = open.map(o => ({ id: o.id, order_number: o.order_number, client_name: o.client_name, status: o.status, age: o.age, balance: o.total - o.paid }));
    debts.forEach(d => { porCobrar += d.balance; aging[d.age <= 7 ? 0 : d.age <= 15 ? 1 : d.age <= 30 ? 2 : 3]!.v += d.balance; });
    debts.sort((a, b) => b.balance - a.balance);

    // Alertas operativas (foto de hoy)
    const { rows: [rep] } = await pool.query(`SELECT COUNT(*)::int AS n FROM payment_reports WHERE portfolio_id=$1 AND status='pending'`, [pf]);
    const { rows: [lg] } = await pool.query(`SELECT COUNT(*) FILTER (WHERE status IN ('por_enviar','guardado'))::int AS por_enviar FROM shipments WHERE portfolio_id=$1`, [pf]);
    const { rows: [ex] } = await pool.query(`SELECT COUNT(*)::int AS n FROM orders WHERE portfolio_id=$1 AND status IN ('draft','pending_confirm','apartada') AND expires_at IS NOT NULL AND expires_at > now() AND expires_at <= now() + interval '48 hours'`, [pf]);
    const avail = await availabilityMap(pf);
    const { rows: prods } = await pool.query(`SELECT id, min_stock FROM products WHERE portfolio_id=$1`, [pf]);
    let stockBajo = 0, agotados = 0;
    for (const pr of prods) { const a = avail.get(pr.id) ?? 0; if (a <= 0) agotados++; if (a <= Math.max(2, Number(pr.min_stock) || 0)) stockBajo++; }

    res.json({
      from, to, prev: { from: prevFrom, to: prevTo, ventas: prev.k.ventas, cobrado: prev.k.cobrado, pedidos: prev.k.pedidos, utilidad: prev.k.utilidad },
      kpis: { ...cur.k, clientesNuevos: nc!.n, porCobrar, pedidosPorCobrar: debts.length },
      series, byStatus,
      byMethod: [...byMethodMap].map(([label, value]) => ({ label, value })),
      byCategory: [...catMap].map(([label, value]) => ({ label, value })),
      topProducts: topBy(cur.lines.filter(r => r.categoria !== 'Descuentos'), 'producto', 'producto', 8),   // los descuentos restan ventas, no son un producto
      topClients: topBy(cur.lines.filter(r => r.client_id), 'client_id', 'client_name', 8),
      aging, debts: debts.slice(0, 8), debtsAll: debts.slice(0, 500),
      alerts: { reportesPendientes: rep!.n, porEnviar: lg!.por_enviar, porVencer: ex!.n, stockBajo, agotados },
    });
  } catch (e: any) { console.error('Overview error:', e); serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Exportación consolidada (datos para el XLSX) ─────────────── */
const EXPORT_SECTIONS = ['resumen', 'pedidos', 'lineas', 'abonos', 'clientes', 'inventario', 'logistica', 'cartera'] as const;
router.get('/export-data', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const rg = rangeOf(req);
    if (!rg) return res.status(400).json({ error: 'Rango de fechas inválido' });
    const { from, to } = rg;
    const want = new Set(String(req.query.sections || '').split(',').filter(s => (EXPORT_SECTIONS as readonly string[]).includes(s)));
    if (!want.size) return res.status(400).json({ error: 'Selecciona al menos un tipo de dato' });
    const out: Record<string, any[]> = {};
    const orderTotals = `LEFT JOIN (SELECT order_id, total, units FROM order_net_totals) t ON t.order_id = o.id
       LEFT JOIN (SELECT order_id, SUM(amount) AS paid FROM payments GROUP BY order_id) pa ON pa.order_id = o.id`;

    if (want.has('resumen')) {
      const { k } = await rangeKpis(pf, from, to);
      out.resumen = [
        ['Desde', from], ['Hasta', to], ['Ventas', k.ventas], ['Cobrado (abonos recibidos)', k.cobrado], ['Pedidos', k.pedidos], ['Ticket promedio', Math.round(k.ticket)],
        ['Unidades vendidas', k.unidades], ['Costo de lo vendido', k.costo], ['Utilidad bruta', k.utilidad], ['Margen bruto %', Number(k.margen.toFixed(1))], ['Clientes activos', k.clientesActivos],
      ].map(([Concepto, Valor]) => ({ Concepto, Valor }));
    }
    if (want.has('pedidos')) {
      const { rows } = await pool.query(
        `SELECT o.order_number, (o.created_at AT TIME ZONE '${TZ}')::date::text AS fecha, u.name AS cliente, u.whatsapp, o.status, COALESCE(t.total,0)::float AS total, COALESCE(pa.paid,0)::float AS abonado, COALESCE(t.units,0)::int AS unidades, o.notes
         FROM orders o LEFT JOIN users u ON u.id = o.client_id ${orderTotals}
         WHERE o.portfolio_id = $1 AND (o.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 ORDER BY o.created_at`, [pf, from, to]);
      out.pedidos = rows.map(r => ({ Pedido: r.order_number, Fecha: r.fecha, Cliente: r.cliente || '', WhatsApp: decrypt(String(r.whatsapp || '')), Estado: r.status, Unidades: r.unidades, Total: r.total, Abonado: r.abonado, Saldo: ['canceled', 'expired'].includes(r.status) ? 0 : Math.max(0, r.total - r.abonado), Notas: r.notes || '' }));   // cancelados/vencidos no se cobran: igual que "Por cobrar hoy" y la hoja Cartera
    }
    if (want.has('lineas')) {
      const { rows } = await pool.query(
        `SELECT o.order_number, (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date::text AS fecha, u.name AS cliente, o.status, COALESCE(p.name, k.name, '') AS producto,
                CASE WHEN oi.kit_id IS NOT NULL THEN 'Kits' ELSE COALESCE(c.name,'') END AS categoria, oi.quantity::int AS qty, oi.price::float AS price
         FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN users u ON u.id = o.client_id
         LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN kits k ON k.id = oi.kit_id
         WHERE o.portfolio_id = $1 AND (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 ORDER BY o.created_at, o.order_number`, [pf, from, to]);
      out.lineas = rows.map(r => ({ Pedido: r.order_number, Fecha: r.fecha, Cliente: r.cliente || '', 'Estado del pedido': r.status, Producto: r.producto, Categoría: r.categoria, Cantidad: r.qty, 'Precio unitario': r.price, Subtotal: r.qty * r.price }));
    }
    if (want.has('abonos')) {
      const { rows } = await pool.query(
        `SELECT pa.payment_date::text AS fecha, o.order_number, u.name AS cliente, pa.method, pa.reference, pa.note, pa.amount::float AS amount
         FROM payments pa JOIN orders o ON o.id = pa.order_id LEFT JOIN users u ON u.id = o.client_id
         WHERE o.portfolio_id = $1 AND pa.payment_date BETWEEN $2 AND $3 ORDER BY pa.payment_date, pa.created_at`, [pf, from, to]);
      out.abonos = rows.map(r => ({ Fecha: r.fecha, Pedido: r.order_number, Cliente: r.cliente || '', Medio: r.method || '', Referencia: r.reference || '', Nota: r.note || '', Valor: r.amount }));
    }
    if (want.has('clientes')) {
      const { rows } = await pool.query(
        `SELECT u.name, u.whatsapp, u.email, u.city, u.address, u.status, (u.created_at AT TIME ZONE '${TZ}')::date::text AS registrado,
                COALESCE(r.pedidos,0)::int AS pedidos, COALESCE(r.comprado,0)::float AS comprado, COALESCE(s.saldo,0)::float AS saldo
         FROM users u
         LEFT JOIN (SELECT o.client_id, COUNT(DISTINCT o.id) AS pedidos, SUM(t.total) AS comprado FROM orders o JOIN order_net_totals t ON t.order_id = o.id AND t.units > 0
                    WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired') AND (o.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 GROUP BY o.client_id) r ON r.client_id = u.id
         LEFT JOIN (SELECT x.client_id, SUM(GREATEST(0, x.total - x.paid)) AS saldo FROM (
                      SELECT o.client_id, COALESCE(t.total,0) AS total, COALESCE(pa.paid,0) AS paid FROM orders o ${orderTotals}
                      WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired')) x GROUP BY x.client_id) s ON s.client_id = u.id
         WHERE u.role='client' AND u.portfolio_id=$1 AND ((u.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 OR r.pedidos IS NOT NULL)
         ORDER BY u.name`, [pf, from, to]);
      out.clientes = rows.map(r => ({ Nombre: r.name, WhatsApp: decrypt(String(r.whatsapp || '')), Correo: decrypt(String(r.email || '')), Ciudad: r.city || '', Dirección: r.address || '', Estado: r.status || '', Registrado: r.registrado, 'Pedidos en el rango': r.pedidos, 'Comprado en el rango': r.comprado, 'Saldo pendiente actual': r.saldo }));
    }
    if (want.has('inventario')) {
      const avail = await availabilityMap(pf);
      const { rows } = await pool.query(`SELECT p.id, p.name, p.code, p.live_code, c.name AS categoria, p.cost::float AS cost, p.shipping_cost::float AS ship, p.price::float AS price, p.stock::int AS stock, p.min_stock::int AS min_stock, p.purchase_date::text AS fecha FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.portfolio_id=$1 ORDER BY p.name`, [pf]);
      out.inventario = rows.map(p => { const a = avail.get(p.id) ?? 0; return { Código: p.live_code || '', Producto: p.name, Barcode: p.code || '', Categoría: p.categoria || '', Costo: p.cost, 'Costo envío': p.ship, 'Precio venta': p.price, Stock: p.stock, Disponible: a, 'Stock mínimo': p.min_stock, Estado: stockStatus(a, p.min_stock), 'Valor a costo': a * (p.cost || 0), 'Fecha de compra': p.fecha || '' }; });
    }
    if (want.has('logistica')) {
      const { rows } = await pool.query(
        `SELECT s.status, s.carrier, s.carrier_other, s.pay_mode, s.amount::float AS amount, s.dimensions, s.city, s.address, o.order_number, (o.created_at AT TIME ZONE '${TZ}')::date::text AS fecha, u.name AS cliente
         FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN users u ON u.id = o.client_id
         WHERE s.portfolio_id = $1 AND (o.created_at AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 ORDER BY o.created_at`, [pf, from, to]);
      out.logistica = rows.map(r => ({ Pedido: r.order_number, 'Fecha del pedido': r.fecha, Cliente: r.cliente || '', Estado: r.status, Transportadora: r.carrier === 'otra' ? (r.carrier_other || 'otra') : (r.carrier || ''), 'Pago del envío': r.pay_mode || '', 'Valor envío': r.amount || 0, Dimensiones: r.dimensions || '', Ciudad: r.city || '', Dirección: r.address || '' }));
    }
    if (want.has('cartera')) {
      const { rows } = await pool.query(
        `SELECT o.order_number, (o.created_at AT TIME ZONE '${TZ}')::date::text AS fecha, u.name AS cliente, u.whatsapp, o.status, t.total::float AS total, COALESCE(pa.paid,0)::float AS paid,
                ((now() AT TIME ZONE '${TZ}')::date - (o.created_at AT TIME ZONE '${TZ}')::date)::int AS age
         FROM orders o LEFT JOIN users u ON u.id = o.client_id
         JOIN (SELECT order_id, total FROM order_net_totals WHERE units > 0) t ON t.order_id = o.id
         LEFT JOIN (SELECT order_id, SUM(amount) AS paid FROM payments GROUP BY order_id) pa ON pa.order_id = o.id
         WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired') AND t.total > COALESCE(pa.paid,0) ORDER BY age DESC`, [pf]);
      out.cartera = rows.map(r => ({ Pedido: r.order_number, Fecha: r.fecha, 'Días abierta': r.age, Cliente: r.cliente || '', WhatsApp: decrypt(String(r.whatsapp || '')), Estado: r.status, Total: r.total, Abonado: r.paid, Saldo: r.total - r.paid }));
    }
    res.json({ from, to, sheets: out });
  } catch (e: any) { console.error('Export error:', e); serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Analítica ─────────────── */
router.get('/analytics', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: items } = await pool.query(`SELECT oi.price, oi.quantity, COALESCE(oi.added_at, o.created_at) AS fecha, p.name AS product_name, p.cost AS p_cost, p.shipping_cost AS p_ship, k.name AS kit_name FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN kits k ON k.id = oi.kit_id WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired')`, [pf]);
    const { rows: comps } = await pool.query(`SELECT k.name AS kit_name, kc.quantity::float AS cq, p.cost::float AS c, p.shipping_cost::float AS s FROM kit_components kc JOIN kits k ON k.id = kc.kit_id JOIN products p ON p.id = kc.product_id WHERE k.portfolio_id = $1`, [pf]);
    const kitCost = new Map<string, { c: number; s: number }>();
    comps.forEach(c => { const o = kitCost.get(c.kit_name) || { c: 0, s: 0 }; o.c += c.cq * c.c; o.s += c.cq * c.s; kitCost.set(c.kit_name, o); });
    const salesLines = items.map(it => {
      const qty = Number(it.quantity); let cost = 0, ship = 0;
      if (it.product_name != null) { cost = Number(it.p_cost || 0); ship = Number(it.p_ship || 0); }
      else if (it.kit_name) { const kc = kitCost.get(it.kit_name); if (kc) { cost = kc.c; ship = kc.s; } }
      return { fecha: new Date(it.fecha).toISOString().slice(0, 10), producto: it.product_name || it.kit_name, qty, venta: Number(it.price) * qty, costo: cost * qty, envio: ship * qty };
    });
    const { rows: paysMonth } = await pool.query(`SELECT to_char(pa.payment_date, 'YYYY-MM') AS month, SUM(pa.amount)::float AS amount FROM payments pa JOIN orders o ON o.id = pa.order_id WHERE o.portfolio_id = $1 GROUP BY 1 ORDER BY 1`, [pf]);
    const { rows: prods } = await pool.query(`SELECT id, name, cost::float AS cost, shipping_cost::float AS ship, stock::int AS stock, min_stock::int AS min_stock, purchase_date FROM products WHERE portfolio_id = $1`, [pf]);
    const { rows: resD } = await pool.query(`SELECT oi.product_id AS pid, SUM(oi.quantity)::int AS q FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired') AND oi.product_id IS NOT NULL GROUP BY 1`, [pf]);
    const { rows: resK } = await pool.query(`SELECT kc.product_id AS pid, SUM(oi.quantity * kc.quantity)::int AS q FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN kit_components kc ON kc.kit_id = oi.kit_id WHERE o.portfolio_id = $1 AND o.status NOT IN ('canceled','expired') GROUP BY 1`, [pf]);
    const rd = new Map(resD.map(r => [r.pid, Number(r.q)]));
    const rk = new Map(resK.map(r => [r.pid, Number(r.q)]));
    let totalCosto = 0, totalEnvio = 0, over90 = 0;
    const lowStock: any[] = [], stockRows: any[] = [];
    for (const p of prods) {
      const avail = Math.max(0, p.stock - (rd.get(p.id) || 0) - (rk.get(p.id) || 0));
      totalCosto += p.cost * avail; totalEnvio += p.ship * avail;
      const days = p.purchase_date ? Math.floor((Date.now() - new Date(p.purchase_date + 'T00:00:00').getTime()) / 86400000) : null;
      if (days !== null && days > 90) over90 += p.cost * avail;
      const status = stockStatus(avail, p.min_stock);
      if (status !== 'EN STOCK') lowStock.push({ name: p.name, available: avail, status });
      stockRows.push({ id: p.id, name: p.name, available: avail, status, cost: p.cost, ship: p.ship, days });
    }
    const { rows: recent } = await pool.query(`SELECT o.id, o.order_number, o.status, o.created_at, u.name AS client_name FROM orders o LEFT JOIN users u ON u.id = o.client_id WHERE o.portfolio_id = $1 ORDER BY o.created_at DESC LIMIT 10`, [pf]);
    const recentOrders = []; for (const o of recent) recentOrders.push({ ...o, ...(await getOrderTotals(o.id)) });
    const { rows: [lg] } = await pool.query(`SELECT COUNT(*) FILTER (WHERE status IN ('por_enviar','guardado'))::int AS por_enviar, COUNT(*) FILTER (WHERE status = 'enviado')::int AS enviados FROM shipments WHERE portfolio_id = $1`, [pf]);
    res.json({ salesLines, paysMonth, inventory: { totalCosto, totalEnvio, over90, over90Pct: totalCosto > 0 ? (over90 / totalCosto) * 100 : 0 }, lowStock, stockRows, recentOrders, logistica: lg });
  } catch (e: any) { console.error('Analytics error:', e); serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Productos ─────────────── */
/* Clientes que han comprado un producto (directo o dentro de kits) y cuántas unidades */
router.get('/products/:id/buyers', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [prod] } = await pool.query(`SELECT id, name FROM products WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!prod) return res.status(404).json({ error: 'Producto no encontrado' });
    const { rows } = await pool.query(
      `SELECT o.id AS order_id, o.order_number, o.status, o.client_id, u.name, u.whatsapp, SUM(x.q)::int AS qty, o.created_at
       FROM (
         SELECT oi.order_id, oi.quantity AS q FROM order_items oi WHERE oi.product_id = $1
         UNION ALL
         SELECT oi.order_id, oi.quantity * kc.quantity FROM order_items oi JOIN kit_components kc ON kc.kit_id = oi.kit_id WHERE kc.product_id = $1
       ) x
       JOIN orders o ON o.id = x.order_id AND o.portfolio_id = $2 AND o.status NOT IN ('canceled','expired')
       LEFT JOIN users u ON u.id = o.client_id
       GROUP BY o.id, o.order_number, o.status, o.client_id, u.name, u.whatsapp, o.created_at
       ORDER BY o.created_at DESC`, [prod.id, pf]);
    const by = new Map<string, any>();
    for (const r of rows) {
      const key = r.client_id || 'none';
      if (!by.has(key)) by.set(key, { client_id: r.client_id, name: r.name || 'Sin cliente', whatsapp: decrypt(String(r.whatsapp || '')), qty: 0, orders: [] });
      const b = by.get(key); b.qty += r.qty;
      b.orders.push({ id: r.order_id, order_number: r.order_number, status: r.status, qty: r.qty });
    }
    const buyers = [...by.values()].sort((x, y) => y.qty - x.qty || x.name.localeCompare(y.name));
    res.json({ product: prod.name, total: buyers.reduce((a, b) => a + b.qty, 0), buyers });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.get('/products', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows } = await pool.query(`SELECT p.*, to_char(p.purchase_date, 'YYYY-MM-DD') AS purchase_date, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.portfolio_id=$1 ORDER BY p.name`, [pf]);
    const avail = await availabilityMap(pf);
    res.json(rows.map(p => {
      const available = avail.get(p.id) ?? 0;
      return { ...p, available, status: stockStatus(available, p.min_stock) };
    }));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

// Permiso para subir una foto de producto a SiteGround (ver utils/media.ts)
router.post('/products/image-token', (req: AuthRequest, res: Response) => {
  if (!mediaConfigured()) return res.status(503).json({ error: 'Las fotos aún no están configuradas en el servidor' });
  res.json({ upload_url: process.env.MEDIA_UPLOAD_URL, token: signMediaToken(pfOf(req)), base_url: mediaBase(), max_bytes: 600 * 1024 });
});

/** Código para el live: 6 caracteres A-Z/0-9, en mayúsculas. Devuelve null si viene vacío; { error } si es inválido o repetido. */
async function cleanLiveCode(raw: any, pf: string, exceptId?: string): Promise<{ code: string | null; error?: string }> {
  const c = String(raw ?? '').trim().toUpperCase();
  if (!c) return { code: null };
  if (!/^[A-Z0-9]{6}$/.test(c)) return { code: null, error: 'El código del live debe tener exactamente 6 letras o números (sin espacios ni símbolos)' };
  const { rows: [d] } = await pool.query(`SELECT id FROM products WHERE portfolio_id=$1 AND live_code=$2 AND ($3::uuid IS NULL OR id <> $3)`, [pf, c, exceptId || null]);
  if (d) return { code: null, error: 'Ese código del live ya lo tiene otro producto' };
  return { code: c };
}

router.post('/products', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { name, code, category_id, cost, shipping_cost, price, stock, min_stock, purchase_date } = req.body;
    if (!String(name || '').trim()) return res.status(400).json({ error: 'El nombre es obligatorio' });
    const img = req.body.image_url !== undefined ? cleanImageUrl(req.body.image_url) : null;
    if (img && !img.ok) return res.status(400).json({ error: img.error });
    const { rows: [dup] } = await pool.query(`SELECT id FROM products WHERE portfolio_id=$1 AND LOWER(name)=LOWER($2)`, [pf, String(name).trim()]);
    if (dup) return res.status(400).json({ error: 'Ya existe un producto con ese nombre' });
    if (code) {
      const { rows: [dc] } = await pool.query(`SELECT id FROM products WHERE portfolio_id=$1 AND code=$2`, [pf, String(code).trim()]);
      if (dc) return res.status(400).json({ error: 'Ese código ya pertenece a otro producto' });
    }
    const lc = await cleanLiveCode(req.body.live_code, pf);
    if (lc.error) return res.status(400).json({ error: lc.error });
    const { rows: [p] } = await pool.query(`INSERT INTO products (portfolio_id, category_id, name, code, cost, shipping_cost, price, stock, min_stock, purchase_date, live_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [pf, category_id || null, String(name).trim(), code ? String(code).trim() : null, Number(cost) || 0, Number(shipping_cost) || 0, Number(price) || 0, Math.max(0, Math.floor(Number(stock) || 0)), Math.max(0, Math.floor(Number(min_stock) || 0)), purchase_date || null, lc.code]);
    if (img) { await pool.query(`UPDATE products SET image_url=$2 WHERE id=$1`, [p.id, img.url]); p.image_url = img.url; }
    res.json(p);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

const PRODUCT_FIELDS = ['name', 'code', 'live_code', 'category_id', 'cost', 'shipping_cost', 'price', 'stock', 'min_stock', 'purchase_date'];
// Cambiar el precio NO toca order_items: cada línea de bolsita guarda el precio con que se agregó (activas, apartadas y pagadas quedan congeladas)
router.put('/products/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const filtered = Object.fromEntries(Object.entries(req.body).filter(([k]) => PRODUCT_FIELDS.includes(k)));
    const { name, code, category_id, cost, shipping_cost, price, stock, min_stock, purchase_date } = filtered as any;
    const img = req.body.image_url !== undefined ? cleanImageUrl(req.body.image_url) : null;
    if (img && !img.ok) return res.status(400).json({ error: img.error });
    const lc = await cleanLiveCode((filtered as any).live_code, pf, req.params.id);   // vacío = conserva el actual
    if (lc.error) return res.status(400).json({ error: lc.error });
    if (code) {
      const { rows: [dc] } = await pool.query(`SELECT id FROM products WHERE portfolio_id=$1 AND code=$2 AND id <> $3`, [pf, String(code).trim(), req.params.id]);
      if (dc) return res.status(400).json({ error: 'Ese código ya pertenece a otro producto' });
    }
    const { rows: [p] } = await pool.query(`UPDATE products SET name=$3, code=$4, category_id=$5, cost=$6, shipping_cost=$7, price=$8, stock=$9, min_stock=$10, purchase_date=$11, live_code=COALESCE($12, live_code) WHERE id=$1 AND portfolio_id=$2 RETURNING *`,
      [req.params.id, pf, String(name || '').trim(), code ? String(code).trim() : null, category_id || null, Number(cost) || 0, Number(shipping_cost) || 0, Number(price) || 0, Math.max(0, Math.floor(Number(stock) || 0)), Math.max(0, Math.floor(Number(min_stock) || 0)), purchase_date || null, lc.code]);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    if (img) { await pool.query(`UPDATE products SET image_url=$3 WHERE id=$1 AND portfolio_id=$2`, [p.id, pf, img.url]); p.image_url = img.url; }
    res.json(p);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/products/:id/stock', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const qty = Math.floor(Number(req.body.qty) || 0);
    const { rows: [p] } = await pool.query(`UPDATE products SET stock = stock + $3, purchase_date = COALESCE($4, purchase_date) WHERE id=$1 AND portfolio_id=$2 RETURNING *`, [req.params.id, pf, qty, req.body.fecha || null]);
    if (!p) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json(p);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/products/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [use1] } = await pool.query(`SELECT 1 FROM order_items WHERE product_id=$1 LIMIT 1`, [req.params.id]);
    const { rows: [use2] } = await pool.query(`SELECT 1 FROM kit_components WHERE product_id=$1 LIMIT 1`, [req.params.id]);
    if (use1 || use2) return res.status(409).json({ error: 'No se puede eliminar: está usado en pedidos o kits' });
    const { rowCount } = await pool.query(`DELETE FROM products WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!rowCount) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Categorías (CON CONTEO Y BLOQUEO) ─────────────── */
router.get('/categories', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows } = await pool.query(
      `SELECT c.id, c.name, COUNT(p.id)::int AS product_count 
       FROM categories c 
       LEFT JOIN products p ON p.category_id = c.id AND p.portfolio_id = $1
       WHERE c.portfolio_id = $1 
       GROUP BY c.id, c.name 
       ORDER BY c.name`, [pf]);
    res.json(rows);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/categories', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const name = String(req.body.name || '').replace(/\s+/g, ' ').trim().toUpperCase();
    if (!name) return res.status(400).json({ error: 'Nombre obligatorio' });
    const { rows: [dupN] } = await pool.query(`SELECT id FROM categories WHERE portfolio_id=$1 AND UPPER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g')))=$2`, [pf, name]);
    if (dupN) return res.status(400).json({ error: 'Esa categoría ya existe' });
    const { rows: [c] } = await pool.query(`INSERT INTO categories (portfolio_id, name) VALUES ($1,$2) RETURNING *`, [pf, name]);
    res.json(c);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/categories/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const name = String(req.body.name || '').replace(/\s+/g, ' ').trim().toUpperCase();
    if (!name) return res.status(400).json({ error: 'Nombre obligatorio' });
    // compara sin espacios sobrantes para detectar duplicados reales (incluidas las importadas con espacios)
    const { rows: [dup] } = await pool.query(`SELECT id FROM categories WHERE portfolio_id=$1 AND UPPER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g')))=$2 AND id <> $3`, [pf, name, req.params.id]);
    if (dup) return res.status(400).json({ error: 'Esa categoría ya existe' });
    const { rows: [c] } = await pool.query(`UPDATE categories SET name=$3 WHERE id=$1 AND portfolio_id=$2 RETURNING *`, [req.params.id, pf, name]);
    if (!c) return res.status(404).json({ error: 'Categoría no encontrada' });
    res.json(c);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

// Eliminar categoría. Si tiene productos hay que decidir a dónde van: ?move_to=<id de otra categoría> o ?move_to=none (sin categoría)
router.delete('/categories/:id', async (req: AuthRequest, res: Response) => {
  const db = await pool.connect();
  try {
    const pf = pfOf(req);
    await db.query('BEGIN');
    const { rows: [cat] } = await db.query(`SELECT id, name FROM categories WHERE id=$1 AND portfolio_id=$2 FOR UPDATE`, [req.params.id, pf]);
    if (!cat) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Categoría no encontrada' }); }
    const { rows: [cnt] } = await db.query(`SELECT COUNT(*)::int AS n FROM products WHERE category_id=$1 AND portfolio_id=$2`, [cat.id, pf]);
    if (cnt.n > 0) {
      const moveTo = String(req.query.move_to || '');
      if (!moveTo) { await db.query('ROLLBACK'); return res.status(409).json({ error: `La categoría tiene ${cnt.n} producto(s). Elige a dónde moverlos.`, code: 'has_products', product_count: cnt.n }); }
      let target: string | null = null;
      if (moveTo !== 'none') {
        const { rows: [t] } = await db.query(`SELECT id FROM categories WHERE id=$1 AND portfolio_id=$2 AND id <> $3`, [moveTo, pf, cat.id]);
        if (!t) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'La categoría de destino no es válida' }); }
        target = t.id;
      }
      await db.query(`UPDATE products SET category_id=$1 WHERE category_id=$2 AND portfolio_id=$3`, [target, cat.id, pf]);
    }
    await db.query(`DELETE FROM categories WHERE id=$1 AND portfolio_id=$2`, [cat.id, pf]);
    await db.query('COMMIT');
    res.json({ ok: true, moved: cnt.n });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* cerrada */ }
    serverError(res, e, 'Error del servidor');
  } finally { db.release(); }
});

/* ─────────────── Kits ─────────────── */
router.get('/kits', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: kits } = await pool.query(`SELECT * FROM kits WHERE portfolio_id=$1 ORDER BY name`, [pf]);
    const out = [];
    for (const k of kits) {
      const { rows: comps } = await pool.query(`SELECT kc.id, kc.product_id, kc.quantity, p.name AS product_name FROM kit_components kc JOIN products p ON p.id = kc.product_id WHERE kc.kit_id=$1`, [k.id]);
      out.push({ ...k, components: comps, available: await kitAvailable(k.id) });
    }
    res.json(out);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/kits', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { name, price, components } = req.body;
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Nombre obligatorio' });
    if (!Array.isArray(components) || !components.length) return res.status(400).json({ error: 'Agrega al menos un producto al kit' });
    const { rows: [k] } = await pool.query(`INSERT INTO kits (portfolio_id, name, price) VALUES ($1,$2,$3) RETURNING *`, [pf, String(name).trim(), Number(price) || 0]);
    for (const c of components) await pool.query(`INSERT INTO kit_components (kit_id, product_id, quantity) VALUES ($1,$2,$3)`, [k.id, c.product_id, Math.max(1, Math.floor(Number(c.quantity) || 1))]);
    res.json(k);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/kits/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { name, price, components } = req.body;
    const { rows: [k] } = await pool.query(`UPDATE kits SET name=$3, price=$4 WHERE id=$1 AND portfolio_id=$2 RETURNING *`, [req.params.id, pf, String(name || '').trim(), Number(price) || 0]);
    if (!k) return res.status(404).json({ error: 'Kit no encontrado' });
    if (Array.isArray(components)) {
      await pool.query(`DELETE FROM kit_components WHERE kit_id=$1`, [k.id]);
      for (const c of components) await pool.query(`INSERT INTO kit_components (kit_id, product_id, quantity) VALUES ($1,$2,$3)`, [k.id, c.product_id, Math.max(1, Math.floor(Number(c.quantity) || 1))]);
    }
    res.json(k);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/kits/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rows: [use] } = await pool.query(`SELECT 1 FROM order_items WHERE kit_id=$1 LIMIT 1`, [req.params.id]);
    if (use) return res.status(409).json({ error: 'No se puede eliminar: está usado en pedidos' });
    const { rowCount } = await pool.query(`DELETE FROM kits WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Kit no encontrado' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Clientes (CON DESENCRIPTACIÓN CORREGIDA) ─────────────── */
router.get('/clients', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.whatsapp, u.email, u.city, u.address, u.status, u.created_at,
         (u.pin_hash IS NOT NULL AND NOT COALESCE(u.must_change_pin, FALSE)) AS activated,
         COALESCE(SUM(o.total),0) AS total, COALESCE(SUM(o.paid),0) AS paid, COUNT(o.id)::int AS orders
       FROM users u
       LEFT JOIN LATERAL (
         SELECT o.id, t.total,
           (SELECT COALESCE(SUM(pa.amount),0) FROM payments pa WHERE pa.order_id=o.id) AS paid
         FROM orders o JOIN order_net_totals t ON t.order_id=o.id AND t.units > 0
         WHERE o.client_id=u.id AND o.status <> 'canceled'
       ) o ON true
       WHERE u.role='client' AND u.portfolio_id=$1
       GROUP BY u.id ORDER BY u.name`, [pf]);
    res.json(rows.map(r => ({
      ...r,
      whatsapp: decrypt(String(r.whatsapp || '')),
      email: decrypt(String(r.email || '')),
      total: Number(r.total),
      paid: Number(r.paid),
      balance: Math.max(0, Number(r.total) - Number(r.paid))
    })));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/clients', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { name, whatsapp, city, address, pin } = req.body;
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Nombre obligatorio' });
    const tel = whatsapp ? String(whatsapp).replace(/\D/g, '') : null;
    if (tel) {
      const { rows: [dup] } = await pool.query(`SELECT id FROM users WHERE whatsapp=$1 AND portfolio_id=$2`, [tel, pf]);
      if (dup) return res.status(400).json({ error: 'Ese WhatsApp ya está registrado' });
    }
    const pinHash = pin ? await bcrypt.hash(String(pin), 10) : null;
    const { rows: [c] } = await pool.query(`INSERT INTO users (portfolio_id, role, whatsapp, pin_hash, name, city, address, status) VALUES ($1,'client',$2,$3,$4,$5,$6,'Activo') RETURNING id, name, whatsapp, city, address, status`,
      [pf, tel, pinHash, String(name).trim(), city || null, address || null]);
    res.json(c);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});


/* ── Invitaciones de activación: la tienda envía por WhatsApp un enlace de un solo uso (vence en 48 h).
   Sirve para clientes sin activar y también para restablecer el PIN de quien no tiene correo. ── */
const INVITE_HOURS = 48;
const inviteUrl = () => (process.env.APP_URL || 'https://app.tuliveshop.com').replace(/\/+$/, '');
async function makeInvite(userId: string) {
  const token = randomBytes(32).toString('base64url');
  await pool.query(`UPDATE client_invites SET used_at=NOW() WHERE user_id=$1 AND used_at IS NULL`, [userId]);   // un solo enlace vigente por cliente
  await pool.query(`INSERT INTO client_invites (user_id, token_hash, expires_at) VALUES ($1,$2, NOW() + ($3 || ' hours')::interval)`,
    [userId, createHash('sha256').update(token).digest('hex'), String(INVITE_HOURS)]);
  return inviteUrl() + '/activar.html?t=' + token;
}
const waNumber = (w: string) => { const d = String(w || '').replace(/\D/g, ''); return d.length === 10 ? '57' + d : d; };   // Colombia: 10 dígitos → +57
const inviteMessage = (name: string, store: string, link: string) =>
  `Hola ${String(name).split(' ')[0]} 👋 Activa tu cuenta de ${store} para ver tus pedidos y abonos: ${link}\n(El enlace vence en ${INVITE_HOURS} horas y solo sirve una vez.)`;

router.post('/clients/invite-pending', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [st] } = await pool.query(`SELECT name FROM portfolios WHERE id=$1`, [pf]);
    const { rows } = await pool.query(
      `SELECT id, name, whatsapp FROM users WHERE role='client' AND portfolio_id=$1 AND status='Activo'
         AND NULLIF(whatsapp,'') IS NOT NULL AND (pin_hash IS NULL OR COALESCE(must_change_pin, FALSE)) ORDER BY name LIMIT 500`, [pf]);
    const out: any[] = [];
    for (const c of rows) {
      const wa = decrypt(String(c.whatsapp || ''));
      const link = await makeInvite(c.id);
      out.push({ id: c.id, name: c.name, whatsapp: wa, link, wa_url: 'https://wa.me/' + waNumber(wa) + '?text=' + encodeURIComponent(inviteMessage(c.name, st?.name || 'tu tienda', link)) });
    }
    res.json({ hours: INVITE_HOURS, invites: out });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.post('/clients/:id/invite', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [c] } = await pool.query(`SELECT id, name, whatsapp FROM users WHERE id=$1 AND role='client' AND portfolio_id=$2`, [req.params.id, pf]);
    if (!c) return res.status(404).json({ error: 'Cliente no encontrado' });
    const wa = decrypt(String(c.whatsapp || ''));
    if (String(wa).replace(/\D/g, '').length < 8) return res.status(400).json({ error: 'Este cliente no tiene un WhatsApp válido. Edítalo primero.' });
    const { rows: [st] } = await pool.query(`SELECT name FROM portfolios WHERE id=$1`, [pf]);
    const link = await makeInvite(c.id);
    const message = inviteMessage(c.name, st?.name || 'tu tienda', link);
    res.json({ name: c.name, whatsapp: wa, link, message, hours: INVITE_HOURS, wa_url: 'https://wa.me/' + waNumber(wa) + '?text=' + encodeURIComponent(message) });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/clients/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { name, whatsapp, city, address, status } = req.body;
    const tel = whatsapp ? String(whatsapp).replace(/\D/g, '') : null;
    if (tel) {
      const { rows: [dup] } = await pool.query(`SELECT id FROM users WHERE whatsapp=$1 AND portfolio_id=$2 AND id <> $3`, [tel, pf, req.params.id]);
      if (dup) return res.status(400).json({ error: 'Ese WhatsApp ya está registrado' });
    }
    const { rows: [c] } = await pool.query(`UPDATE users SET name=$3, whatsapp=$4, city=$5, address=$6, status=$7 WHERE id=$1 AND portfolio_id=$2 AND role='client' RETURNING id, name, whatsapp, city, address, status`,
      [req.params.id, pf, String(name || '').trim(), tel, city || null, address || null, status || 'Activo']);
    if (!c) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json(c);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Pedidos (CON RUTA POST AGREGADA) ─────────────── */
router.post('/orders', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { client_id } = req.body;
    const status = String(req.body.status || 'apartada');
    if (!['draft', 'pending_confirm', 'apartada'].includes(status)) return res.status(400).json({ error: 'Estado inicial inválido' });
    if (!client_id || !/^[0-9a-f-]{36}$/i.test(String(client_id))) return res.status(400).json({ error: 'Selecciona un cliente' });
    const { rows: [cl] } = await pool.query(`SELECT id FROM users WHERE id=$1 AND portfolio_id=$2 AND role='client'`, [client_id, pf]);
    if (!cl) return res.status(404).json({ error: 'Cliente no encontrado en esta tienda' });
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : null;
    const notes = String(req.body.notes || '').trim().slice(0, 500) || null;   // pedidos creados por el admin no vencen
    const o = await withOrderNumber(pf, async (db, order_number) => {   // numeración en fila: no se repiten números
      const { rows: [row] } = await db.query(
        `INSERT INTO orders (portfolio_id, client_id, order_number, status, notes, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,NULL, COALESCE((($6::date)::timestamp + interval '12 hours') AT TIME ZONE '${TZ}', NOW())) RETURNING *`,
        [pf, client_id, order_number, status, notes, date]);
      return row;
    });
    return res.json(o);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.get('/orders', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const status = req.query.status ? String(req.query.status) : '';
    const q = req.query.q ? String(req.query.q).toLowerCase() : '';
    const { rows } = await pool.query(
      `SELECT o.id, o.client_id, o.order_number, o.status, o.notes, o.expires_at, o.created_at,
              u.name AS client_name, u.whatsapp AS client_whatsapp,
              COALESCE(t.total,0)::float AS total, COALESCE(t.subtotal,0)::float AS subtotal, COALESCE(t.discount,0)::float AS discount, COALESCE(t.items_count,0)::int AS items_count, COALESCE(pa.paid,0)::float AS paid
       FROM orders o
       LEFT JOIN users u ON u.id = o.client_id
       LEFT JOIN (SELECT order_id, total, subtotal, discount, units AS items_count FROM order_net_totals) t ON t.order_id = o.id
       LEFT JOIN (SELECT order_id, SUM(amount) AS paid FROM payments GROUP BY order_id) pa ON pa.order_id = o.id
       WHERE o.portfolio_id=$1 AND ($2 = '' OR o.status=$2) AND ($3 = '' OR LOWER(o.order_number) LIKE '%'||$3||'%' OR LOWER(COALESCE(u.name,'')) LIKE '%'||$3||'%')
       ORDER BY o.created_at DESC LIMIT 500`, [pf, status, q]);
    res.json(rows.map(o => ({ ...o, balance: Math.max(0, Number(o.total) - Number(o.paid)) })));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

// Vista previa del próximo número de pedido (Ventas); el número definitivo se asigna al guardar
router.get('/orders/next-number', async (req: AuthRequest, res: Response) => {
  try { res.json({ order_number: await nextOrderNumber(pfOf(req)) }); }
  catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.get('/orders/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [o] } = await pool.query(`SELECT o.*, u.name AS client_name, u.whatsapp AS client_whatsapp, u.city AS client_city, u.address AS client_address FROM orders o LEFT JOIN users u ON u.id = o.client_id WHERE o.id=$1 AND o.portfolio_id=$2`, [req.params.id, pf]);
    if (!o) return res.status(404).json({ error: 'Pedido no encontrado' });
    const { rows: items } = await pool.query(`SELECT oi.id, oi.product_id, oi.kit_id, oi.quantity, oi.price, oi.added_at, p.name AS product_name, k.name AS kit_name FROM order_items oi LEFT JOIN products p ON p.id=oi.product_id LEFT JOIN kits k ON k.id=oi.kit_id WHERE oi.order_id=$1 ORDER BY oi.added_at`, [o.id]);
    const { rows: payments } = await pool.query(`SELECT * FROM payments WHERE order_id=$1 ORDER BY payment_date, created_at`, [o.id]);
    const { rows: discounts } = await pool.query(
      `SELECT id, amount::float AS amount, percent::float AS percent, note, to_char(discount_date, 'YYYY-MM-DD') AS discount_date, created_at
         FROM order_discounts WHERE order_id=$1 ORDER BY discount_date, created_at`, [o.id]);
    res.json({ ...o, items, payments, discounts, ...(await getOrderTotals(o.id)) });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/orders/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { status, notes } = req.body;
    const ALLOW = ['draft', 'pending_confirm', 'apartada', 'paid', 'shipped', 'delivered', 'canceled'];
    if (status && !ALLOW.includes(status)) return res.status(400).json({ error: 'Estado inválido' });
    const { rows: [o] } = await pool.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!o) return res.status(404).json({ error: 'Pedido no encontrado' });
    const newStatus = status || o.status;
    const newExpires = newStatus === 'draft' ? new Date(Date.now() + 12 * 3600 * 1000).toISOString() : null;
    const { rows: [up] } = await pool.query(`UPDATE orders SET status=$3, notes=$4, expires_at=$5, updated_at=NOW() WHERE id=$1 AND portfolio_id=$2 RETURNING *`, [req.params.id, pf, newStatus, notes !== undefined ? notes : o.notes, newExpires]);
    if (newStatus === 'paid' && o.status !== 'paid') await ensureShipmentFor(o.id, pf);
    res.json(up);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/orders/:id/items', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const { product_id, kit_id } = req.body;
  const qty = Math.min(1000, Math.max(1, Math.floor(Number(req.body.quantity) || 1)));
  if (!product_id && !kit_id) return res.status(400).json({ error: 'Indica un producto o kit' });

  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [order] } = await db.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2 FOR UPDATE`, [req.params.id, pf]);
    if (!order) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Pedido no encontrado' }); }
    if (['canceled', 'expired'].includes(order.status)) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Pedido cerrado' }); }

    let price = 0;
    // Solo el administrador puede fijar un precio distinto al de lista para esta línea (queda congelado en la bolsita)
    const priceOverride = req.body.price !== undefined && req.body.price !== null && req.body.price !== '' && Number(req.body.price) >= 0 ? Number(req.body.price) : null;
    if (product_id) {
      const { rows: [p] } = await db.query(`SELECT price FROM products WHERE id=$1 AND portfolio_id=$2`, [product_id, pf]);
      if (!p) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Producto no encontrado' }); }
      await lockProducts(db, [product_id]);
      const avail = await productAvailable(product_id, db);
      if (avail < qty) { await db.query('ROLLBACK'); return res.status(409).json({ error: `Stock insuficiente. Disponibles: ${avail}` }); }
      price = Number(p.price);
    } else {
      const { rows: [k] } = await db.query(`SELECT price FROM kits WHERE id=$1 AND portfolio_id=$2`, [kit_id, pf]);
      if (!k) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Kit no encontrado' }); }
      await lockProducts(db, await kitProductIds(kit_id, db));
      const avail = await kitAvailable(kit_id, db);
      if (avail < qty) { await db.query('ROLLBACK'); return res.status(409).json({ error: `Stock insuficiente del kit. Disponibles: ${avail}` }); }
      price = Number(k.price);
    }

    if (priceOverride !== null) price = priceOverride;
    // Fecha de la línea (Ventas): define en qué día cuenta la venta en reportes. Sin fecha = ahora.
    const lineDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : null;
    await db.query(`INSERT INTO order_items (order_id, product_id, kit_id, quantity, price, added_at) VALUES ($1,$2,$3,$4,$5, COALESCE((($6::date)::timestamp + interval '12 hours') AT TIME ZONE '${TZ}', NOW()))`, [order.id, product_id || null, kit_id || null, qty, price, lineDate]);
    await db.query('COMMIT');
    res.json({ ok: true, ...(await getOrderTotals(order.id)) });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ }
    serverError(res, e, 'Error del servidor');
  } finally {
    db.release();
  }
});

/* Editar una línea del pedido: producto/kit, cantidad, precio y fecha */
router.put('/orders/:id/items/:itemId', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const product_id = req.body.product_id || null, kit_id = req.body.kit_id || null;
  const qty = parseInt(req.body.quantity);
  const price = Number(req.body.price);
  if ((!product_id && !kit_id) || (product_id && kit_id)) return res.status(400).json({ error: 'Elige un producto o un kit' });
  if (!(qty >= 1)) return res.status(400).json({ error: 'Cantidad inválida' });
  if (!(price >= 0)) return res.status(400).json({ error: 'Precio inválido' });
  const lineDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? String(req.body.date) : null;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [order] } = await db.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2 FOR UPDATE`, [req.params.id, pf]);
    if (!order) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Pedido no encontrado' }); }
    if (['canceled', 'expired'].includes(order.status)) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Pedido cerrado' }); }
    const { rows: [old] } = await db.query(`SELECT * FROM order_items WHERE id=$1 AND order_id=$2 FOR UPDATE`, [req.params.itemId, order.id]);
    if (!old) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Línea no encontrada' }); }
    if (product_id) {
      const { rows: [p] } = await db.query(`SELECT id FROM products WHERE id=$1 AND portfolio_id=$2`, [product_id, pf]);
      if (!p) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Producto no encontrado' }); }
    } else {
      const { rows: [k] } = await db.query(`SELECT id FROM kits WHERE id=$1 AND portfolio_id=$2`, [kit_id, pf]);
      if (!k) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Kit no encontrado' }); }
    }
    const involved = [
      ...(old.product_id ? [old.product_id] : []), ...(old.kit_id ? await kitProductIds(old.kit_id, db) : []),
      ...(product_id ? [product_id] : []), ...(kit_id ? await kitProductIds(kit_id, db) : []),
    ];
    await lockProducts(db, involved);
    await db.query(`UPDATE order_items SET product_id=$1, kit_id=$2, quantity=$3, price=$4,
      added_at = COALESCE((($5::date)::timestamp + interval '12 hours') AT TIME ZONE '${TZ}', added_at) WHERE id=$6`,
      [product_id, kit_id, qty, price, lineDate, old.id]);
    // Verifica que ningún producto afectado quede con stock negativo (sin recortar a 0)
    const { rows: neg } = await db.query(`
      SELECT p.name, p.stock - (
        COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.product_id=p.id AND o.status NOT IN ('canceled','expired')),0) +
        COALESCE((SELECT SUM(oi.quantity*kc.quantity) FROM order_items oi JOIN orders o ON o.id=oi.order_id JOIN kit_components kc ON kc.kit_id=oi.kit_id WHERE kc.product_id=p.id AND o.status NOT IN ('canceled','expired')),0)
      ) AS left FROM products p WHERE p.id = ANY($1)`, [[...new Set(involved)]]);
    const bad = neg.find((r: any) => Number(r.left) < 0);
    if (bad) { await db.query('ROLLBACK'); return res.status(409).json({ error: `Stock insuficiente de ${bad.name}. Faltan ${-Number(bad.left)}` }); }
    await db.query('COMMIT');
    res.json({ ok: true, ...(await getOrderTotals(order.id)) });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ }
    serverError(res, e, 'Error del servidor');
  } finally { db.release(); }
});

router.delete('/orders/:id/items/:itemId', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [order] } = await pool.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!order) return res.status(404).json({ error: 'Pedido no encontrado' });
    if (['canceled', 'expired'].includes(order.status)) return res.status(400).json({ error: 'Pedido cerrado' });
    await pool.query(`DELETE FROM order_items WHERE id=$1 AND order_id=$2`, [req.params.itemId, order.id]);
    res.json({ ok: true, ...(await getOrderTotals(order.id)) });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Abonos (CON AUTO-CAMBIO A PAGADA) ─────────────── */
// Abono manual. Si la referencia de la transacción ya está en otro abono de la tienda responde 409 (DUP_REFERENCE)
// con el número de pedido; el panel advierte y solo registra si el administrador confirma (allow_duplicate_reference).
router.post('/orders/:id/payments', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const amount = Number(req.body.amount) || 0;
  if (amount <= 0) return res.status(400).json({ error: 'Valor inválido' });
  const reference = String(req.body.reference ?? '').trim().slice(0, 120);
  const refErr = referenceError(reference);
  if (refErr) return res.status(400).json({ error: refErr });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [order] } = await db.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2 FOR UPDATE`, [req.params.id, pf]);
    if (!order) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Pedido no encontrado' }); }
    await lockPortfolioPayments(db, pf);
    if (req.body.allow_duplicate_reference !== true) {
      const dup = await findDuplicateReference(db, pf, reference);
      if (dup) { await db.query('ROLLBACK'); return res.status(409).json(duplicateReferenceBody(dup)); }
    }
    await db.query(`INSERT INTO payments (portfolio_id, order_id, amount, method, reference, note, payment_date) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [pf, order.id, amount, req.body.method || 'Transferencia', reference, req.body.note || null, req.body.payment_date || new Date().toISOString().slice(0, 10)]);
    const totals = await getOrderTotals(order.id, db);
    let newStatus = order.status;
    if (totals.balance <= 0 && ['draft', 'pending_confirm', 'apartada'].includes(order.status)) {
      newStatus = 'paid';
      await db.query(`UPDATE orders SET status='paid', expires_at=NULL, updated_at=NOW() WHERE id=$1`, [order.id]);
      await ensureShipmentFor(order.id, pf, db);
    }
    await db.query('COMMIT');
    res.json({ new_status: newStatus, total: totals.total, paid: totals.paid, balance: totals.balance });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ }
    console.error('ERROR abono manual:', e);
    res.status(500).json({ error: 'Error del servidor al registrar el abono' });
  } finally { db.release(); }
});

router.get('/payments', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows } = await pool.query(
      `SELECT pa.id, pa.order_id, pa.amount::float AS amount, pa.method, pa.reference, pa.note, to_char(pa.payment_date, 'YYYY-MM-DD') AS payment_date, pa.created_at,
              o.order_number, u.name AS client_name
       FROM payments pa
       JOIN orders o ON o.id = pa.order_id
       LEFT JOIN users u ON u.id = o.client_id
       WHERE pa.portfolio_id = $1
       ORDER BY pa.payment_date DESC, pa.created_at DESC LIMIT 50`, [pf]);
    // Descuentos recientes en la misma lista (kind='discount'): no son dinero recibido, se marcan aparte
    const { rows: disc } = await pool.query(
      `SELECT d.id, d.order_id, d.amount::float AS amount, 'Descuento aplicado' AS method, d.percent::float AS percent, d.note,
              to_char(d.discount_date, 'YYYY-MM-DD') AS payment_date, d.created_at, o.order_number, u.name AS client_name, 'discount' AS kind
         FROM order_discounts d JOIN orders o ON o.id = d.order_id LEFT JOIN users u ON u.id = o.client_id
        WHERE d.portfolio_id = $1 ORDER BY d.discount_date DESC, d.created_at DESC LIMIT 50`, [pf]);
    const all = [...rows.map((r: any) => ({ ...r, kind: 'payment' })), ...disc]
      .sort((a: any, b: any) => String(b.payment_date).localeCompare(String(a.payment_date)) || +new Date(b.created_at) - +new Date(a.created_at))
      .slice(0, 50);
    res.json(all);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/** Editar un abono (monto, fecha, medio, referencia). Recalcula el estado de la bolsita. */
router.put('/payments/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [pay] } = await pool.query(`SELECT * FROM payments WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!pay) return res.status(404).json({ error: 'Abono no encontrado' });
    const amount = req.body.amount !== undefined ? Number(req.body.amount) : Number(pay.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
    const date = req.body.payment_date ? String(req.body.payment_date).slice(0, 10) : null;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Fecha inválida' });

    const before = await getOrderTotals(pay.order_id);
    const maxAllowed = before.total - (before.paid - Number(pay.amount));
    if (amount > maxAllowed + 0.5) return res.status(400).json({ error: `El monto supera el saldo de la bolsita (máximo ${Math.round(maxAllowed)})` });

    // Referencia nueva o cambiada: se advierte si ya está en otro abono de la tienda
    // La referencia es obligatoria también al editar (un abono no puede quedar sin referencia)
    const newRef = req.body.reference !== undefined ? String(req.body.reference).trim().slice(0, 120) : String(pay.reference ?? '');
    const refErr = referenceError(newRef);
    if (refErr) return res.status(400).json({ error: refErr });
    if (req.body.reference !== undefined && req.body.allow_duplicate_reference !== true
        && normRef(req.body.reference) !== normRef(pay.reference)) {
      const dup = await findDuplicateReference(pool, pf, req.body.reference, pay.id);
      if (dup) return res.status(409).json(duplicateReferenceBody(dup));
    }

    await pool.query(
      `UPDATE payments SET amount=$2, method=COALESCE($3, method), reference=$4, note=$5, payment_date=COALESCE($6::date, payment_date) WHERE id=$1`,
      [pay.id, amount, req.body.method ? String(req.body.method) : null,
       newRef,
       req.body.note !== undefined ? (String(req.body.note).trim() || null) : pay.note, date]);

    const totals = await getOrderTotals(pay.order_id);
    const { rows: [order] } = await pool.query(`SELECT status FROM orders WHERE id=$1`, [pay.order_id]);
    let newStatus = order?.status;
    if (order && totals.balance <= 0 && ['draft', 'pending_confirm', 'apartada'].includes(order.status)) {
      newStatus = 'paid';
      await pool.query(`UPDATE orders SET status='paid', expires_at=NULL, updated_at=NOW() WHERE id=$1`, [pay.order_id]);
      await ensureShipmentFor(pay.order_id, pf);
    } else if (order && order.status === 'paid' && totals.balance > 0) {
      newStatus = 'apartada';
      await pool.query(`UPDATE orders SET status='apartada', updated_at=NOW() WHERE id=$1`, [pay.order_id]);
    }
    res.json({ ok: true, new_status: newStatus, ...totals });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/payments/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [pay] } = await pool.query(`SELECT * FROM payments WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!pay) return res.status(404).json({ error: 'Abono no encontrado' });
    await pool.query(`DELETE FROM payments WHERE id=$1`, [pay.id]);
    const totals = await getOrderTotals(pay.order_id);
    const { rows: [order] } = await pool.query(`SELECT status FROM orders WHERE id=$1`, [pay.order_id]);
    let newStatus = order?.status;
    if (order && order.status === 'paid' && totals.balance > 0) {
      newStatus = 'apartada';
      await pool.query(`UPDATE orders SET status='apartada', updated_at=NOW() WHERE id=$1`, [pay.order_id]);
    }
    res.json({ ok: true, new_status: newStatus, ...totals });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Descuentos / notas crédito ───────────────
   Se registran desde el formulario de abonos («Descuento aplicado»), pero NO son abonos:
   bajan el total del pedido y las ventas; no cuentan como dinero cobrado ni exigen referencia bancaria.
   Se da en porcentaje (sobre el subtotal de productos) o en pesos. Máximo: el saldo pendiente. */
async function syncPaidStatus(db: any, orderId: string, pf: string) {
  const t = await getOrderTotals(orderId, db);
  const { rows: [o] } = await db.query(`SELECT status FROM orders WHERE id=$1`, [orderId]);
  let status = o?.status;
  // subtotal (no total): un descuento del 100% deja el total en 0 y el pedido igual queda Pagado (no vence)
  if (o && t.subtotal > 0 && t.balance <= 0 && ['draft', 'pending_confirm', 'apartada'].includes(o.status)) {
    status = 'paid';
    await db.query(`UPDATE orders SET status='paid', expires_at=NULL, updated_at=NOW() WHERE id=$1`, [orderId]);
    await ensureShipmentFor(orderId, pf, db);
  } else if (o && o.status === 'paid' && t.balance > 0) {
    status = 'apartada';
    await db.query(`UPDATE orders SET status='apartada', updated_at=NOW() WHERE id=$1`, [orderId]);
  }
  return { new_status: status, ...t };
}

router.post('/orders/:id/discounts', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const b = req.body || {};
  const hasPct = b.percent !== undefined && b.percent !== null && String(b.percent).trim() !== '';
  const pct = hasPct ? Number(b.percent) : null;
  if (hasPct && !(Number.isFinite(pct) && pct! > 0 && pct! <= 100)) return res.status(400).json({ error: 'El porcentaje debe ser mayor que 0 y máximo 100' });
  if (!hasPct && !(Number(b.amount) > 0)) return res.status(400).json({ error: 'Indica el porcentaje o el monto del descuento' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : null;
  const note = String(b.note ?? '').trim().slice(0, 200) || null;
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [order] } = await db.query(`SELECT * FROM orders WHERE id=$1 AND portfolio_id=$2 FOR UPDATE`, [req.params.id, pf]);
    if (!order) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Pedido no encontrado' }); }
    if (['canceled', 'expired'].includes(order.status)) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'Pedido cerrado' }); }
    const t = await getOrderTotals(order.id, db);
    // El porcentaje se calcula en el servidor sobre el subtotal de productos (redondeado a pesos)
    const amount = hasPct ? Math.round(t.subtotal * pct! / 100) : Math.round(Number(b.amount));
    if (!(amount > 0)) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'El descuento resulta en $0: revisa el porcentaje o el monto' }); }
    if (amount > t.balance + 0.5) {
      await db.query('ROLLBACK');
      return res.status(400).json({ error: `El descuento (${Math.round(amount)}) supera el saldo pendiente del pedido (${Math.round(t.balance)})` });
    }
    await db.query(
      `INSERT INTO order_discounts (portfolio_id, order_id, amount, percent, note, discount_date, created_by)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6::date, (NOW() AT TIME ZONE 'America/Bogota')::date),$7)`,
      [pf, order.id, amount, pct, note, date, req.user!.id]);
    const out = await syncPaidStatus(db, order.id, pf);
    await db.query('COMMIT');
    res.json({ ok: true, amount, ...out });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ }
    serverError(res, e, 'Error al aplicar el descuento');
  } finally { db.release(); }
});

router.delete('/discounts/:id', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [d] } = await db.query(`DELETE FROM order_discounts WHERE id=$1 AND portfolio_id=$2 RETURNING order_id`, [req.params.id, pf]);
    if (!d) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Descuento no encontrado' }); }
    const out = await syncPaidStatus(db, d.order_id, pf);
    await db.query('COMMIT');
    res.json({ ok: true, ...out });
  } catch (e: any) {
    try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ }
    serverError(res, e, 'Error al quitar el descuento');
  } finally { db.release(); }
});

/* ─────────────── Logística ─────────────── */
router.get('/logistics', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const st = req.query.status ? String(req.query.status) : '';
    const { rows } = await pool.query(`SELECT s.*, o.order_number, o.status AS order_status, u.name AS client_name, u.whatsapp AS client_whatsapp, u.city AS client_city, u.address AS client_address FROM shipments s JOIN orders o ON o.id = s.order_id LEFT JOIN users u ON u.id = o.client_id WHERE s.portfolio_id = $1 AND ($2 = '' OR s.status = $2) ORDER BY s.created_at DESC`, [pf, st]);
    res.json(rows);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/logistics/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const b = req.body || {};
    const action = b.action === 'send' ? 'send' : 'save';
    const { rows: [s] } = await pool.query(`SELECT * FROM shipments WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!s) return res.status(404).json({ error: 'Envío no encontrado' });
    const CARRIERS = ['Interrapidísimo', 'Envía', 'Coordinadora', 'Servientrega', 'envío local', 'otra'];
    const carrier = CARRIERS.includes(b.carrier) ? b.carrier : s.carrier;
    const carrierOther = b.carrier_other !== undefined ? String(b.carrier_other).trim() : s.carrier_other;
    const payMode = ['adelantado', 'por_cobrar'].includes(b.pay_mode) ? b.pay_mode : s.pay_mode;
    const amount = Math.max(0, b.amount !== undefined ? Number(b.amount) || 0 : Number(s.amount) || 0);
    const dimensions = b.dimensions !== undefined ? String(b.dimensions).trim() : s.dimensions;
    const city = b.city !== undefined ? String(b.city).trim() : s.city;
    const address = b.address !== undefined ? String(b.address).trim() : s.address;
    const addressKind = ['principal', 'temporal'].includes(b.address_kind) ? b.address_kind : s.address_kind;
    if (action === 'send') {
      const needOther = carrier === 'envío local' || carrier === 'otra';
      if (!city || !address || (needOther && !carrierOther))
        return res.status(400).json({ error: 'Para Enviar completa: transportadora (con nombre si es local/otra), ciudad y dirección. El monto puede ser 0.' });
    }
    if (addressKind === 'principal' && b.city !== undefined && b.address !== undefined) {
      const { rows: [o] } = await pool.query(`SELECT client_id FROM orders WHERE id=$1`, [s.order_id]);
      if (o?.client_id && city && address) await pool.query(`UPDATE users SET city=$2, address=$3 WHERE id=$1`, [o.client_id, city, address]);
    }
    const status = action === 'send' ? 'enviado' : 'guardado';
    const { rows: [up] } = await pool.query(`UPDATE shipments SET pay_mode=$3, amount=$4, carrier=$5, carrier_other=$6, dimensions=$7, city=$8, address=$9, address_kind=$10, status=$11::text, shipped_at=CASE WHEN $11::text='enviado' THEN NOW() ELSE shipped_at END, updated_at=NOW() WHERE id=$1 AND portfolio_id=$2 RETURNING *`,
      [s.id, pf, payMode, amount, carrier, carrierOther || null, dimensions || null, city || null, address || null, addressKind, status]);
    if (action === 'send') {
      await pool.query(`UPDATE orders SET status='shipped', updated_at=NOW() WHERE id=$1 AND status IN ('paid','apartada','pending_confirm','draft')`, [s.order_id]);
      emitStore(pf, 'stock-updated');
    }
    res.json(up);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});


/* ─────────────── Finanzas: gastos, gastos fijos y resumen de utilidad neta ─────────────── */
const cleanTxt = (v: any, max: number) => String(v ?? '').trim().slice(0, max);
const expenseBody = (b: any) => {
  const concept = cleanTxt(b.concept, 120), category = cleanTxt(b.category, 60) || 'Otros';
  const amount = Number(b.amount);
  if (!concept) return { error: 'Escribe el concepto del gasto' };
  if (!(amount > 0) || amount > 1e11) return { error: 'El valor debe ser mayor a 0' };
  return { concept, category, amount, payment_method: cleanTxt(b.payment_method, 40) || null, note: cleanTxt(b.note, 300) || null };
};
const nextDueOf = (freq: string, startDate: string, cur: string) => {
  if (freq === 'weekly') return addDays(cur, 7);
  const y = Number(cur.slice(0, 4)), m = Number(cur.slice(5, 7));       // m: mes actual (1-12)
  const ny = m === 12 ? y + 1 : y, nm = m === 12 ? 1 : m + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();               // días del mes siguiente
  const day = Math.min(Number(startDate.slice(8, 10)), dim);            // conserva el día de inicio (31 → fin de mes)
  return ny + '-' + String(nm).padStart(2, '0') + '-' + String(day).padStart(2, '0');
};
/* Registra los gastos fijos vencidos (uno por periodo). Es idempotente: cada periodo se cierra en una transacción con bloqueo. */
async function materializeRecurring(pf: string) {
  const t = bogotaToday();
  const { rows: due } = await pool.query(`SELECT id FROM expense_recurring WHERE portfolio_id=$1 AND active AND next_due <= $2`, [pf, t]);
  for (const d of due) {
    for (let i = 0; i < 36; i++) {
      const db = await pool.connect();
      let more = false;
      try {
        await db.query('BEGIN');
        const { rows: [r] } = await db.query(`SELECT * FROM expense_recurring WHERE id=$1 AND active AND next_due <= $2 FOR UPDATE`, [d.id, t]);
        if (r) {
          const due = String(r.next_due instanceof Date ? r.next_due.toISOString() : r.next_due).slice(0, 10);
          const start = String(r.start_date instanceof Date ? r.start_date.toISOString() : r.start_date).slice(0, 10);
          await db.query(`INSERT INTO expenses (portfolio_id, expense_date, concept, category, amount, note, recurring_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [pf, due, r.concept, r.category, r.amount, r.note, r.id]);
          await db.query(`UPDATE expense_recurring SET next_due=$2 WHERE id=$1`, [r.id, nextDueOf(r.frequency, start, due)]);
          more = true;
        }
        await db.query('COMMIT');
      } catch (e) { try { await db.query('ROLLBACK'); } catch { /* ya cerrada */ } throw e; }
      finally { db.release(); }
      if (!more) break;
    }
  }
}
const expRow = (r: any) => ({ ...r, amount: Number(r.amount), expense_date: String(r.expense_date instanceof Date ? r.expense_date.toISOString() : r.expense_date).slice(0, 10) });
const recRow = (r: any) => ({ ...r, amount: Number(r.amount), start_date: String(r.start_date instanceof Date ? r.start_date.toISOString() : r.start_date).slice(0, 10), next_due: String(r.next_due instanceof Date ? r.next_due.toISOString() : r.next_due).slice(0, 10) });

router.get('/expenses', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req); const rg = rangeOf(req);
    if (!rg) return res.status(400).json({ error: 'Rango de fechas inválido' });
    await materializeRecurring(pf);
    const { rows } = await pool.query(`SELECT * FROM expenses WHERE portfolio_id=$1 AND expense_date BETWEEN $2 AND $3 ORDER BY expense_date DESC, created_at DESC LIMIT 2000`, [pf, rg.from, rg.to]);
    const { rows: cats } = await pool.query(`SELECT DISTINCT category FROM expenses WHERE portfolio_id=$1 ORDER BY category`, [pf]);
    res.json({ from: rg.from, to: rg.to, expenses: rows.map(expRow), categories: cats.map((c: any) => c.category) });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.post('/expenses', async (req: AuthRequest, res: Response) => {
  try {
    const v: any = expenseBody(req.body); if (v.error) return res.status(400).json({ error: v.error });
    const date = isDay(req.body.expense_date) ? req.body.expense_date : bogotaToday();
    const { rows: [r] } = await pool.query(`INSERT INTO expenses (portfolio_id, expense_date, concept, category, amount, payment_method, note) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [pfOf(req), date, v.concept, v.category, v.amount, v.payment_method, v.note]);
    res.json(expRow(r));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.get('/expenses/recurring', async (req: AuthRequest, res: Response) => {
  try {
    await materializeRecurring(pfOf(req));
    const { rows } = await pool.query(`SELECT * FROM expense_recurring WHERE portfolio_id=$1 ORDER BY active DESC, concept`, [pfOf(req)]);
    res.json(rows.map(recRow));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.post('/expenses/recurring', async (req: AuthRequest, res: Response) => {
  try {
    const v: any = expenseBody(req.body); if (v.error) return res.status(400).json({ error: v.error });
    const freq = req.body.frequency === 'weekly' ? 'weekly' : 'monthly';
    const start = isDay(req.body.start_date) ? req.body.start_date : bogotaToday();
    const { rows: [r] } = await pool.query(`INSERT INTO expense_recurring (portfolio_id, concept, category, amount, frequency, start_date, next_due, note) VALUES ($1,$2,$3,$4,$5,$6,$6,$7) RETURNING *`,
      [pfOf(req), v.concept, v.category, v.amount, freq, start, v.note]);
    await materializeRecurring(pfOf(req));
    const { rows: [fresh] } = await pool.query(`SELECT * FROM expense_recurring WHERE id=$1`, [r.id]);
    res.json(recRow(fresh));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.put('/expenses/recurring/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [cur] } = await pool.query(`SELECT * FROM expense_recurring WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!cur) return res.status(404).json({ error: 'Gasto fijo no encontrado' });
    const b = req.body;
    const v: any = expenseBody({ concept: b.concept ?? cur.concept, category: b.category ?? cur.category, amount: b.amount ?? cur.amount, note: b.note ?? cur.note });
    if (v.error) return res.status(400).json({ error: v.error });
    const active = b.active === undefined ? cur.active : !!b.active;
    // Al reactivar un gasto fijo no se cobran los periodos en que estuvo pausado: la próxima fecha salta a hoy o más adelante
    let next = String(cur.next_due instanceof Date ? cur.next_due.toISOString() : cur.next_due).slice(0, 10);
    if (active && !cur.active) { const t = bogotaToday(); const st = String(cur.start_date instanceof Date ? cur.start_date.toISOString() : cur.start_date).slice(0, 10); let g = 0; while (next < t && g++ < 400) next = nextDueOf(cur.frequency, st, next); }
    const { rows: [r] } = await pool.query(`UPDATE expense_recurring SET concept=$3, category=$4, amount=$5, note=$6, active=$7, next_due=$8 WHERE id=$1 AND portfolio_id=$2 RETURNING *`,
      [cur.id, pf, v.concept, v.category, v.amount, v.note, active, next]);
    res.json(recRow(r));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.delete('/expenses/recurring/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM expense_recurring WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Gasto fijo no encontrado' });
    res.json({ ok: true });   // los gastos ya registrados se conservan
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.put('/expenses/:id', async (req: AuthRequest, res: Response) => {
  try {
    const v: any = expenseBody(req.body); if (v.error) return res.status(400).json({ error: v.error });
    const date = isDay(req.body.expense_date) ? req.body.expense_date : null;
    const { rows: [r] } = await pool.query(`UPDATE expenses SET concept=$3, category=$4, amount=$5, payment_method=$6, note=$7, expense_date=COALESCE($8::date, expense_date) WHERE id=$1 AND portfolio_id=$2 RETURNING *`,
      [req.params.id, pfOf(req), v.concept, v.category, v.amount, v.payment_method, v.note, date]);
    if (!r) return res.status(404).json({ error: 'Gasto no encontrado' });
    res.json(expRow(r));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});
router.delete('/expenses/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM expenses WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Gasto no encontrado' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* Resumen financiero del rango + serie de los últimos 12 meses (hasta el mes de "to") */
router.get('/finance/summary', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req); const rg = rangeOf(req);
    if (!rg) return res.status(400).json({ error: 'Rango de fechas inválido' });
    await materializeRecurring(pf);
    const { from, to } = rg;
    let y = Number(to.slice(0, 4)), m = Number(to.slice(5, 7)) - 11;
    while (m < 1) { m += 12; y--; }
    const winFrom = y + '-' + String(m).padStart(2, '0') + '-01';
    const [cur, win, expR, expW, last, shipR] = await Promise.all([
      rangeKpis(pf, from, to),
      Promise.all([saleLines(pf, winFrom, to), payRows(pf, winFrom, to)]),
      pool.query(`SELECT category, SUM(amount)::float AS total, COUNT(*)::int AS n FROM expenses WHERE portfolio_id=$1 AND expense_date BETWEEN $2 AND $3 GROUP BY category ORDER BY total DESC`, [pf, from, to]),
      pool.query(`SELECT to_char(expense_date,'YYYY-MM') AS m, SUM(amount)::float AS total FROM expenses WHERE portfolio_id=$1 AND expense_date BETWEEN $2 AND $3 GROUP BY 1`, [pf, winFrom, to]),
      pool.query(`SELECT MAX(expense_date)::text AS d FROM expenses WHERE portfolio_id=$1`, [pf]),
      // Envío de compra de la mercancía vendida (shipping_cost del producto, o de los componentes del kit), por día
      pool.query(`SELECT (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date::text AS d,
                  SUM(COALESCE(p.shipping_cost, (SELECT SUM(kc.quantity*pp.shipping_cost) FROM kit_components kc JOIN products pp ON pp.id=kc.product_id WHERE kc.kit_id=oi.kit_id), 0) * oi.quantity)::float AS envio
           FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN products p ON p.id = oi.product_id
           WHERE o.portfolio_id=$1 AND o.status NOT IN ('canceled','expired')
             AND (COALESCE(oi.added_at, o.created_at) AT TIME ZONE '${TZ}')::date BETWEEN $2 AND $3 GROUP BY 1`, [pf, winFrom, to]),
    ]);
    const months: any[] = [];
    { let yy = Number(winFrom.slice(0, 4)), mm = Number(winFrom.slice(5, 7)); const ey = Number(to.slice(0, 4)), em = Number(to.slice(5, 7));
      while (yy < ey || (yy === ey && mm <= em)) { months.push({ month: yy + '-' + String(mm).padStart(2, '0'), ventas: 0, costo: 0, envio: 0, cobrado: 0, gastos: 0 }); mm++; if (mm > 12) { mm = 1; yy++; } } }
    const at = new Map(months.map(x => [x.month, x]));
    for (const l of win[0]) { const o = at.get(String(l.d).slice(0, 7)); if (o) { o.ventas += l.venta; o.costo += l.costo; } }
    for (const p of win[1]) { const o = at.get(String(p.d).slice(0, 7)); if (o) o.cobrado += p.amount; }
    let envioRange = 0;
    for (const e of shipR.rows) { const o = at.get(String(e.d).slice(0, 7)); if (o) o.envio += e.envio; if (e.d >= from && e.d <= to) envioRange += e.envio; }
    for (const g of expW.rows) { const o = at.get(g.m); if (o) o.gastos += g.total; }
    const gastos = expR.rows.map((r: any) => ({ category: r.category, total: r.total, n: r.n }));
    res.json({
      from, to, ventas: cur.k.ventas, costo: cur.k.costo, envio_compra: envioRange, cobrado: cur.k.cobrado,
      gastos_total: gastos.reduce((a: number, r: any) => a + r.total, 0), gastos_por_categoria: gastos,
      last_expense_date: last.rows[0]?.d || null, today: bogotaToday(), months,
    });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Objetivos y Donaciones ─────────────── */
router.get('/goals', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(`SELECT g.*, COALESCE(SUM(gp.amount),0)::float AS contributed FROM goals g LEFT JOIN goal_payments gp ON gp.goal_id = g.id WHERE g.portfolio_id = $1 GROUP BY g.id ORDER BY g.created_at`, [pfOf(req)]);
    res.json(rows.map(r => ({ ...r, target: Number(r.target), contributed: Number(r.contributed) })));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/goals', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [cnt] } = await pool.query(`SELECT COUNT(*)::int AS n FROM goals WHERE portfolio_id=$1`, [pf]);
    if (cnt.n >= 3) return res.status(400).json({ error: 'Máximo tres objetivos por tienda' });
    const { rows: [g] } = await pool.query(`INSERT INTO goals (portfolio_id, name, target) VALUES ($1,$2,$3) RETURNING *`, [pf, String(req.body.name || '').trim(), Number(req.body.target) || 0]);
    res.json({ ...g, target: Number(g.target), contributed: 0 });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/goals/:id', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [g] } = await pool.query(`UPDATE goals SET name=COALESCE(NULLIF($3,''), name), target=COALESCE($4, target), active=COALESCE($5, active) WHERE id=$1 AND portfolio_id=$2 RETURNING *`,
      [req.params.id, pf, req.body.name !== undefined ? String(req.body.name).trim() : null, req.body.target !== undefined ? Number(req.body.target) || null : null, req.body.active !== undefined ? !!req.body.active : null]);
    if (!g) return res.status(404).json({ error: 'Objetivo no encontrado' });
    res.json(g);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/goals/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM goals WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Objetivo no encontrado' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/goals/:id/payments', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const amount = Number(req.body.amount) || 0;
    if (amount <= 0) return res.status(400).json({ error: 'El aporte debe ser mayor a 0' });
    const { rows: [g] } = await pool.query(`SELECT id FROM goals WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pf]);
    if (!g) return res.status(404).json({ error: 'Objetivo no encontrado' });
    const { rows: [p] } = await pool.query(`INSERT INTO goal_payments (portfolio_id, goal_id, amount, payment_date) VALUES ($1,$2,$3,$4) RETURNING *`, [pf, g.id, amount, req.body.payment_date || new Date().toISOString().slice(0, 10)]);
    res.json(p);
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/goal-payments/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM goal_payments WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Aporte no encontrado' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.get('/donations', async (req: AuthRequest, res: Response) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM donations WHERE portfolio_id=$1 ORDER BY donation_date DESC, created_at DESC`, [pfOf(req)]);
    res.json(rows.map(r => ({ ...r, amount: Number(r.amount) })));
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.post('/donations', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const entity = String(req.body.entity || '').trim();
    const amount = Number(req.body.amount) || 0;
    if (!entity || amount <= 0) return res.status(400).json({ error: 'Entidad y valor mayores a 0 son obligatorios' });
    const { rows: [d] } = await pool.query(`INSERT INTO donations (portfolio_id, entity, amount, certificate, donation_date, note, kind) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [pf, entity, amount, req.body.certificate || null, req.body.donation_date || new Date().toISOString().slice(0, 10), req.body.note || null, ['diezmo', 'ofrenda', 'donacion'].includes(req.body.kind) ? req.body.kind : 'donacion']);
    res.json({ ...d, amount: Number(d.amount) });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.delete('/donations/:id', async (req: AuthRequest, res: Response) => {
  try {
    const { rowCount } = await pool.query(`DELETE FROM donations WHERE id=$1 AND portfolio_id=$2`, [req.params.id, pfOf(req)]);
    if (!rowCount) return res.status(404).json({ error: 'Donación no encontrada' });
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Configuración ─────────────── */
import { cleanTheme, BAGS_ICONS, bagsIcon } from '../utils/theme.js';
import { cleanWallet, effectiveWallet } from '../utils/wallets.js';
import { serverError } from '../utils/http.js';
function parseTheme(raw?: string): any { try { return raw ? cleanTheme(JSON.parse(raw)) : null; } catch { return null; } }

router.get('/settings', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows: [p] } = await pool.query(`SELECT * FROM portfolios WHERE id=$1`, [pf]);
    const { rows: sets } = await pool.query(`SELECT key, value FROM settings WHERE portfolio_id=$1`, [pf]);
    const map: Record<string, string> = {};
    sets.forEach(s => { map[s.key] = s.value; });
    const rules = await draftRules(pf);
    res.json({
      bre_b_key: p.bre_b_key, wallet: effectiveWallet(map.wallet, p.bre_b_key),
      whatsapp_number: p.whatsapp_number, whatsapp_template: p.whatsapp_template,
      order_prefix: p.order_prefix, order_digits: p.order_digits, order_start: p.order_start,
      min_payment_amount: Number(map.min_payment_amount || 10000),
      draft_hold_hours: rules.holdHours, max_qty_per_client: rules.maxQtyPerClient, wholesale_enabled: rules.wholesale,
      bags_label: map.bags_label || '',
      bags_icon: bagsIcon(map.bags_icon),
      shipping_template: map.shipping_template || '',
      help_template: map.help_template || '',
      invoice_config: map.invoice_config ? JSON.parse(map.invoice_config) : null,
      profit_config: map.profit_config ? JSON.parse(map.profit_config) : null,
      theme: parseTheme(map.theme),
      ui_style: p.ui_style === 'flat' ? 'flat' : 'glass',   // estilo si el tema no trae uno
    });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

router.put('/settings', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const b = req.body;
    // «Vender al por mayor» y máximo de unidades por cliente: se validan ANTES de guardar cualquier cosa
    if (b.wholesale_enabled !== undefined && typeof b.wholesale_enabled !== 'boolean') return res.status(400).json({ error: 'Valor inválido para «Vender al por mayor».' });
    if (b.max_qty_per_client !== undefined) {
      const n = Number(b.max_qty_per_client);
      const wholesale = b.wholesale_enabled !== undefined ? b.wholesale_enabled : (await draftRules(pf)).wholesale;
      if (!Number.isInteger(n) || n < 0) return res.status(400).json({ error: 'El máximo de unidades debe ser un número entero.' });
      if (!wholesale && (n < 1 || n > RETAIL_MAX_QTY)) {
        return res.status(400).json({ error: `Sin «Vender al por mayor», el máximo por producto y cliente es de 1 a ${RETAIL_MAX_QTY} unidades. Actívalo para permitir más.` });
      }
    }
    await pool.query(`UPDATE portfolios SET bre_b_key = COALESCE(NULLIF($2, ''), bre_b_key), whatsapp_number = COALESCE(NULLIF($3, ''), whatsapp_number), whatsapp_template = COALESCE($4, whatsapp_template), order_prefix = COALESCE(NULLIF($5, ''), order_prefix), order_digits = COALESCE($6, order_digits), order_start = COALESCE($7, order_start) WHERE id = $1`,
      [pf, b.bre_b_key !== undefined ? String(b.bre_b_key).trim() : '', b.whatsapp_number !== undefined ? String(b.whatsapp_number).trim() : '', b.whatsapp_template !== undefined ? String(b.whatsapp_template) : null, b.order_prefix !== undefined ? String(b.order_prefix).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : '', b.order_digits !== undefined ? Math.min(8, Math.max(3, Number(b.order_digits) || 5)) : null, b.order_start !== undefined ? Math.max(1, Number(b.order_start) || 1) : null]);
    const upsert = async (key: string, value: string) => pool.query(`INSERT INTO settings (portfolio_id, key, value) VALUES ($1,$2,$3) ON CONFLICT (portfolio_id, key) DO UPDATE SET value = EXCLUDED.value`, [pf, key, value]);
    if (b.wallet !== undefined) {
      const w = cleanWallet(b.wallet);
      if (!w.ok) return res.status(400).json({ error: w.error });
      await pool.query(`UPDATE portfolios SET bre_b_key = $2 WHERE id = $1`, [pf, w.wallet.value]);
      await upsert('wallet', JSON.stringify({ country: w.wallet.country, provider: w.wallet.provider }));
    }
    if (b.min_payment_amount !== undefined) await upsert('min_payment_amount', String(Number(b.min_payment_amount) || 0));
    if (b.draft_hold_hours !== undefined) await upsert('draft_hold_hours', String(cleanHoldHours(b.draft_hold_hours)));
    if (b.wholesale_enabled !== undefined) await upsert('wholesale_enabled', b.wholesale_enabled ? 'true' : 'false');
    if (b.max_qty_per_client !== undefined) await upsert('max_qty_per_client', String(cleanMaxQty(b.max_qty_per_client)));
    if (b.bags_label !== undefined) await upsert('bags_label', String(b.bags_label).trim().slice(0, 30));
    if (b.bags_icon !== undefined) await upsert('bags_icon', BAGS_ICONS.includes(String(b.bags_icon)) ? String(b.bags_icon) : '🛍️');
    if (b.shipping_template !== undefined) await upsert('shipping_template', String(b.shipping_template).slice(0, 500));
    if (b.help_template !== undefined) await upsert('help_template', String(b.help_template).slice(0, 500));
    if (b.invoice_config !== undefined) await upsert('invoice_config', JSON.stringify(b.invoice_config));
    if (b.profit_config !== undefined) await upsert('profit_config', JSON.stringify(b.profit_config));
    if (b.theme !== undefined) {
      if (b.theme === null) await pool.query(`DELETE FROM settings WHERE portfolio_id=$1 AND key='theme'`, [pf]);
      else {
        const th = cleanTheme(b.theme);
        if (!th) return res.status(400).json({ error: 'Colores inválidos: usa el formato #RRGGBB' });
        await upsert('theme', JSON.stringify(th));
      }
    }
    res.json({ ok: true });
  } catch (e: any) { serverError(res, e, 'Error del servidor'); }
});

/* ─────────────── Importador JSON (CON LECTURA FLEXIBLE DE WHATSAPP) ─────────────── */
/* ─────────────── Copia de seguridad en JSON (mismo formato que acepta /import-json) ─────────────── */
const BACKUP_STATUS: Record<string, string> = { draft: 'Pendiente', pending_confirm: 'Pendiente', apartada: 'Apartado', paid: 'Pagado', shipped: 'Enviado', delivered: 'Entregado', canceled: 'Cancelado' };
router.get('/backup-json', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const day = (col: string) => `to_char((${col} AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD')`;
    const [pfRow, cats, prods, kits, comps, clients, orders, items, pays, inv] = await Promise.all([
      pool.query(`SELECT name, order_prefix, order_start, order_digits FROM portfolios WHERE id=$1`, [pf]),
      pool.query(`SELECT name FROM categories WHERE portfolio_id=$1 ORDER BY name`, [pf]),
      pool.query(`SELECT p.name, c.name AS categoria, p.code, p.live_code, p.cost::float AS cost, p.shipping_cost::float AS ship, p.price::float AS price, p.stock, p.min_stock,
                         to_char(p.purchase_date::date, 'YYYY-MM-DD') AS fecha, p.image_url
                  FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.portfolio_id=$1 ORDER BY p.name`, [pf]),
      pool.query(`SELECT id, name, price::float AS price FROM kits WHERE portfolio_id=$1 ORDER BY name`, [pf]),
      pool.query(`SELECT kc.kit_id, p.name AS producto, kc.quantity FROM kit_components kc JOIN products p ON p.id = kc.product_id JOIN kits k ON k.id = kc.kit_id WHERE k.portfolio_id=$1`, [pf]),
      pool.query(`SELECT name, whatsapp, city, address, status FROM users WHERE portfolio_id=$1 AND role='client' ORDER BY name`, [pf]),
      pool.query(`SELECT o.id, o.order_number, u.name AS cliente, ${day('o.created_at')} AS fecha, o.status, o.notes FROM orders o LEFT JOIN users u ON u.id = o.client_id WHERE o.portfolio_id=$1 ORDER BY o.created_at, o.order_number`, [pf]),
      pool.query(`SELECT oi.order_id, COALESCE(p.name, k.name, '') AS producto, oi.quantity::int AS cantidad, oi.price::float AS precio, ${day('COALESCE(oi.added_at, o.created_at)')} AS fecha
                  FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN products p ON p.id = oi.product_id LEFT JOIN kits k ON k.id = oi.kit_id
                  WHERE o.portfolio_id=$1 ORDER BY oi.added_at`, [pf]),
      pool.query(`SELECT o.order_number AS pedido, pa.payment_date::date::text AS fecha, pa.amount::float AS valor, pa.method AS medio, pa.reference AS referencia, pa.note AS nota
                  FROM payments pa JOIN orders o ON o.id = pa.order_id WHERE pa.portfolio_id=$1 ORDER BY pa.payment_date, pa.created_at`, [pf]),
      pool.query(`SELECT value FROM settings WHERE portfolio_id=$1 AND key='invoice_config'`, [pf]),
    ]);
    const compByKit = new Map<string, any[]>();
    comps.rows.forEach((c: any) => { (compByKit.get(c.kit_id) || compByKit.set(c.kit_id, []).get(c.kit_id)!).push({ producto: c.producto, cantidad: c.quantity }); });
    const linesByOrder = new Map<string, any[]>();
    items.rows.forEach((l: any) => { (linesByOrder.get(l.order_id) || linesByOrder.set(l.order_id, []).get(l.order_id)!).push({ producto: l.producto, cantidad: l.cantidad, precio: l.precio, fecha: l.fecha }); });
    let invoiceConfig: any = null; try { invoiceConfig = inv.rows[0] ? JSON.parse(inv.rows[0].value) : null; } catch { /* config ilegible: se omite */ }
    const f = pfRow.rows[0] || {};
    res.json({
      app: 'tuliveshop', version: 1, tienda: f.name || '', exportadoEn: new Date().toISOString(),
      orderNumbering: { prefix: f.order_prefix, start: f.order_start, digits: f.order_digits },
      ...(invoiceConfig ? { invoiceConfig } : {}),
      categories: cats.rows.map((c: any) => c.name),
      inventory: prods.rows.map((p: any) => ({ producto: p.name, categoria: p.categoria || '', codigo: p.code || '', codigoLive: p.live_code || '', costo: p.cost, envio: p.ship, precio: p.price, stock: p.stock, minimo: p.min_stock, fechaCompra: p.fecha || '', ...(p.image_url ? { imagen: p.image_url } : {}) })),
      kits: kits.rows.map((k: any) => ({ nombre: k.name, precioVenta: k.price, componentes: compByKit.get(k.id) || [] })),
      clients: clients.rows.map((c: any) => ({ nombre: c.name, telefono: decrypt(String(c.whatsapp || '')), tiktok: c.city || '', direccion: c.address || '', estado: c.status || 'Activo' })),
      orders: orders.rows.map((o: any) => ({ id: o.order_number, cliente: o.cliente || '', fecha: o.fecha, estado: BACKUP_STATUS[o.status] || 'Pendiente', notas: o.notes || '', lineas: linesByOrder.get(o.id) || [] })),
      payments: pays.rows.map((p: any) => ({ pedido: p.pedido, fecha: p.fecha, valor: p.valor, medio: p.medio || 'Transferencia', referencia: p.referencia || '', nota: p.nota || '' })),
    });
  } catch (e: any) { console.error('ERROR backup-json:', e); serverError(res, e, 'Error al exportar'); }
});

router.post('/import-json', async (req: AuthRequest, res: Response) => {
  const pf = pfOf(req);
  const st = req.body;
  if (!st || typeof st !== 'object' || !Array.isArray(st.inventory) || !Array.isArray(st.orders)) return res.status(400).json({ error: 'El JSON no tiene el formato esperado' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const counts = { categories: 0, products: 0, kits: 0, clients: 0, orders: 0, payments: 0, paymentsOmitidos: 0 };
    const cats = new Set<string>();
    const normCat = (v: any) => String(v ?? '').replace(/\s+/g, ' ').trim().toUpperCase();   // sin espacios sobrantes (evita "CAT" y "CAT " duplicadas)
    (st.categories || []).forEach((c: any) => { const n = normCat(c); if (n) cats.add(n); });
    (st.inventory || []).forEach((p: any) => { const n = normCat(p.categoria); if (n) cats.add(n); });
    for (const name of cats) {
      if (!name) continue;
      const r = await client.query(`SELECT id FROM categories WHERE portfolio_id=$1 AND name=$2`, [pf, name]);
      if (!r.rows.length) { await client.query(`INSERT INTO categories (portfolio_id, name) VALUES ($1,$2)`, [pf, name]); counts.categories++; }
    }
    const catId = async (name: string) => {
      const r = await client.query(`SELECT id FROM categories WHERE portfolio_id=$1 AND name=$2`, [pf, normCat(name)]);
      return r.rows[0]?.id || null;
    };
    const prodIdByName = new Map<string, string>();
    for (const p of st.inventory || []) {
      const name = String(p.producto || '').trim(); if (!name) continue;
      const exist = await client.query(`SELECT id FROM products WHERE portfolio_id=$1 AND LOWER(name)=LOWER($2)`, [pf, name]);
      if (exist.rows.length) { prodIdByName.set(name, exist.rows[0].id); continue; }
      const r = await client.query(`INSERT INTO products (portfolio_id, category_id, name, code, cost, shipping_cost, price, stock, min_stock, purchase_date, live_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, (SELECT CASE WHEN $11::text ~ '^[A-Z0-9]{6}$' AND NOT EXISTS (SELECT 1 FROM products x WHERE x.portfolio_id=$1 AND x.live_code=$11::text) THEN $11::text END)) RETURNING id`,
        [pf, await catId(p.categoria), name, p.codigo ? String(p.codigo).trim() : null, Number(p.costo) || 0, Number(p.envio) || 0, Number(p.precio) || 0, Math.max(0, Math.floor(Number(p.stock) || 0)), Math.max(0, Math.floor(Number(p.minimo) || 0)), p.fechaCompra || null, String(p.codigoLive || '').toUpperCase()]);
      const img = cleanImageUrl(p.imagen);   // solo URLs de la carpeta de fotos de esta plataforma
      if (img.ok && img.url) await client.query(`UPDATE products SET image_url=$2 WHERE id=$1`, [r.rows[0].id, img.url]);
      prodIdByName.set(name, r.rows[0].id); counts.products++;
    }
    const kitIdByName = new Map<string, string>();
    for (const k of st.kits || []) {
      const name = String(k.nombre || '').trim(); if (!name) continue;
      const exist = await client.query(`SELECT id FROM kits WHERE portfolio_id=$1 AND LOWER(name)=LOWER($2)`, [pf, name]);
      let kitId = exist.rows[0]?.id;
      if (!kitId) {
        const r = await client.query(`INSERT INTO kits (portfolio_id, name, price) VALUES ($1,$2,$3) RETURNING id`, [pf, name, Number(k.precioVenta) || 0]);
        kitId = r.rows[0].id; counts.kits++;
      } else {
        await client.query(`UPDATE kits SET price=$2 WHERE id=$1`, [kitId, Number(k.precioVenta) || 0]);
        await client.query(`DELETE FROM kit_components WHERE kit_id=$1`, [kitId]);
      }
      kitIdByName.set(name, kitId);
      for (const c of k.componentes || []) {
        const pid = prodIdByName.get(String(c.producto || '').trim());
        if (pid) await client.query(`INSERT INTO kit_components (kit_id, product_id, quantity) VALUES ($1,$2,$3)`, [kitId, pid, Math.max(1, Math.floor(Number(c.cantidad) || 1))]);
      }
    }
    const clientIdByName = new Map<string, string>();
    for (const c of st.clients || []) {
      const name = String(c.nombre || '').trim(); if (!name) continue;
      const tel = String(c.telefono || c.whatsapp || c.celular || '').replace(/\D/g, '') || null;
      let uid: string | null = null;
      if (tel) {
        const r = await client.query(`SELECT id FROM users WHERE portfolio_id=$1 AND whatsapp=$2`, [pf, tel]);
        uid = r.rows[0]?.id || null;
      }
      if (!uid) {
        const r2 = await client.query(`SELECT id FROM users WHERE portfolio_id=$1 AND role='client' AND LOWER(name)=LOWER($2)`, [pf, name]);
        uid = r2.rows[0]?.id || null;
      }
      if (!uid) {
        const r3 = await client.query(`INSERT INTO users (portfolio_id, role, whatsapp, pin_hash, name, city, address, status) VALUES ($1,'client',$2,NULL,$3,$4,$5,$6) RETURNING id`, [pf, tel, name, c.tiktok || null, c.direccion || null, c.estado || 'Activo']);
        uid = r3.rows[0].id; counts.clients++;
      } else {
        await client.query(`UPDATE users SET name=$2, city=COALESCE($3,city), address=COALESCE($4,address), status=$5 WHERE id=$1`, [uid, name, c.tiktok || null, c.direccion || null, c.estado || 'Activo']);
      }
      clientIdByName.set(name, uid as string);
    }
    const STATUS_MAP: Record<string, string> = { 'Pendiente': 'draft', 'Apartado': 'apartada', 'Pagado': 'paid', 'Enviado': 'shipped', 'Entregado': 'delivered', 'Cancelado': 'canceled' };
    const orderIdByNumber = new Map<string, string>();
    for (const o of st.orders || []) {
      const num = String(o.id || '').trim(); if (!num) continue;
      const exist = await client.query(`SELECT id FROM orders WHERE portfolio_id=$1 AND order_number=$2`, [pf, num]);
      if (exist.rows.length) { orderIdByNumber.set(num, exist.rows[0].id); continue; }
      const clientId = clientIdByName.get(String(o.cliente || '').trim()) || null;
      const r = await client.query(`INSERT INTO orders (portfolio_id, client_id, order_number, status, notes, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,NULL,$6) RETURNING id`,
        [pf, clientId, num, STATUS_MAP[o.estado] || 'draft', o.notas || null, o.fecha ? new Date(o.fecha + 'T12:00:00') : new Date()]);
      orderIdByNumber.set(num, r.rows[0].id); counts.orders++;
      for (const l of o.lineas || []) {
        const pname = String(l.producto || '').trim();
        const pid = prodIdByName.get(pname) || null;
        const kid = pid ? null : (kitIdByName.get(pname) || null);
        await client.query(`INSERT INTO order_items (order_id, product_id, kit_id, quantity, price, added_at) VALUES ($1,$2,$3,$4,$5,$6)`,
          [r.rows[0].id, pid, kid, Math.max(1, Math.floor(Number(l.cantidad) || 1)), Number(l.precio) || 0, l.fecha ? new Date(l.fecha + 'T12:00:00') : (o.fecha ? new Date(o.fecha + 'T12:00:00') : new Date())]);
      }
    }
    for (const p of st.payments || []) {
      const oid = orderIdByNumber.get(String(p.pedido || '').trim());
      if (!oid) continue;
      const fecha = p.fecha ? new Date(p.fecha + 'T12:00:00') : new Date();
      const dup = await client.query(`SELECT 1 FROM payments WHERE order_id=$1 AND payment_date=$2 AND amount=$3 AND method=$4 AND COALESCE(reference,'')=COALESCE($5,'') LIMIT 1`, [oid, fecha, Number(p.valor) || 0, p.medio || 'Transferencia', p.referencia || null]);
      if (dup.rows.length) { counts.paymentsOmitidos++; continue; }
      await client.query(`INSERT INTO payments (portfolio_id, order_id, amount, method, reference, note, payment_date) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [pf, oid, Number(p.valor) || 0, p.medio || 'Transferencia', p.referencia || null, p.nota || null, fecha]);
      counts.payments++;
    }
    await client.query(`UPDATE orders o SET status='paid', expires_at=NULL WHERE o.portfolio_id=$1 AND o.status IN ('draft','apartada') AND (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id=o.id) > 0 AND (SELECT COALESCE(SUM(pa.amount),0) FROM payments pa WHERE pa.order_id=o.id) >= (SELECT total FROM order_net_totals WHERE order_id=o.id)`, [pf]);
    await client.query(`INSERT INTO shipments (portfolio_id, order_id, status) SELECT o.portfolio_id, o.id, CASE WHEN o.status IN ('shipped','delivered') THEN 'enviado' ELSE 'por_enviar' END FROM orders o WHERE o.portfolio_id=$1 AND o.status IN ('paid','shipped','delivered') AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id=o.id)`, [pf]);
    if (st.orderNumbering) {
      await client.query(`UPDATE portfolios SET order_prefix=$2, order_start=$3, order_digits=$4 WHERE id=$1`, [pf, String(st.orderNumbering.prefix || 'BOL').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'BOL', Math.max(1, Number(st.orderNumbering.start) || 1), Math.min(8, Math.max(3, Number(st.orderNumbering.digits) || 5))]);
    }
    if (st.invoiceConfig) {
      await client.query(`INSERT INTO settings (portfolio_id, key, value) VALUES ($1,'invoice_config',$2) ON CONFLICT (portfolio_id, key) DO UPDATE SET value=EXCLUDED.value`, [pf, JSON.stringify(st.invoiceConfig)]);
    }
    await client.query('COMMIT');
    res.json({ ok: true, counts });
  } catch (e: any) {
    await client.query('ROLLBACK');
    console.error('ERROR import-json:', e);
    serverError(res, e, 'Error al importar');
  } finally {
    client.release();
  }
});

/* ─────────────── BORRADO TOTAL (Zona de peligro) ─────────────── */
router.post('/wipe', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { confirmText } = req.body;
    if (confirmText !== 'Estoy seguro de hacer el borrado') return res.status(400).json({ error: 'Texto de confirmación incorrecto' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM shipments WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM payments WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM payment_reports WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE portfolio_id=$1)`, [pf]);
      await client.query(`DELETE FROM orders WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM kit_components WHERE kit_id IN (SELECT id FROM kits WHERE portfolio_id=$1)`, [pf]);
      await client.query(`DELETE FROM kits WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM products WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM categories WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM users WHERE portfolio_id=$1 AND role='client'`, [pf]);
      await client.query(`DELETE FROM goal_payments WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM goals WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM donations WHERE portfolio_id=$1`, [pf]);
      await client.query(`DELETE FROM settings WHERE portfolio_id=$1`, [pf]);
      await client.query(`UPDATE portfolios SET order_prefix = 'BOL', order_digits = 5, order_start = 1 WHERE id = $1`, [pf]);
      await client.query('COMMIT');
      res.json({ ok: true, message: 'Tienda borrada exitosamente' });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  } catch (e: any) {
    console.error('ERROR wipe:', e);
    serverError(res, e, 'Error al borrar la tienda');
  }
});

/* ─────────────── Reportes de abonos pendientes ─────────────── */
router.get('/orders/reports/pending', async (req: AuthRequest, res: Response) => {
  try {
    const pf = pfOf(req);
    const { rows } = await pool.query(`SELECT pr.id, pr.order_id, pr.amount, pr.reported_at, o.order_number, u.name AS client_name, u.whatsapp AS client_whatsapp FROM payment_reports pr JOIN orders o ON o.id = pr.order_id LEFT JOIN users u ON u.id = o.client_id WHERE pr.portfolio_id = $1 AND pr.status = 'pending' ORDER BY pr.reported_at DESC`, [pf]);
    res.json(rows);
  } catch (e: any) {
    console.error('Error reports pending:', e);
    serverError(res, e, 'Error al cargar reportes');
  }
});

export default router;
