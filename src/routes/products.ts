import { Router } from 'express';
import { pool } from '../db.js';
import { cleanTheme, bagsIcon } from '../utils/theme.js';
import { catalog, effectiveWallet } from '../utils/wallets.js';
import { productAvailable } from '../services/inventory.js';

const router = Router();

const portfolioBySlug = async (slug: string) => {
  const { rows: [pf] } = await pool.query(`SELECT * FROM portfolios WHERE slug = $1`, [slug]);
  return pf && !pf.hidden ? pf : null; // una tienda oculta no existe para el público
};

// Catálogo público (stock disponible en tiempo real)
router.get('/portfolio/:slug', async (req, res) => {
  try {
    const pf = await portfolioBySlug(req.params.slug);
    if (!pf) return res.status(404).json({ error: 'Tienda no encontrada' });
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.code, p.live_code, p.price, p.image_url, c.name AS category,
        GREATEST(0, p.stock
          - COALESCE((SELECT SUM(oi.quantity) FROM order_items oi
                      JOIN orders o ON o.id = oi.order_id
                      WHERE oi.product_id = p.id AND o.status NOT IN ('canceled','expired')), 0)
          - COALESCE((SELECT SUM(oi.quantity * kc.quantity) FROM order_items oi
                      JOIN orders o ON o.id = oi.order_id
                      JOIN kit_components kc ON kc.kit_id = oi.kit_id
                      WHERE oi.kit_id IS NOT NULL AND kc.product_id = p.id
                        AND o.status NOT IN ('canceled','expired')), 0)
        ) AS available
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.portfolio_id = $1 ORDER BY p.name`,
      [pf.id]);
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

// Kits con disponibilidad calculada
router.get('/kits/:slug', async (req, res) => {
  try {
    const pf = await portfolioBySlug(req.params.slug);
    if (!pf) return res.status(404).json({ error: 'Tienda no encontrada' });
    const { rows: kits } = await pool.query(
      `SELECT id, name, price FROM kits WHERE portfolio_id = $1 ORDER BY name`, [pf.id]);
    const result = [];
    for (const k of kits) {
      const { rows: comps } = await pool.query(
        `SELECT kc.product_id, kc.quantity, p.name AS product_name
         FROM kit_components kc JOIN products p ON p.id = kc.product_id
         WHERE kc.kit_id = $1`, [k.id]);
      let min = Infinity;
      for (const c of comps) {
        const avail = await productAvailable(c.product_id);
        min = Math.min(min, Math.floor(avail / Math.max(1, Number(c.quantity))));
      }
      result.push({ ...k, components: comps, available: Number.isFinite(min) ? min : 0 });
    }
    res.json(result);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Error del servidor' }); }
});

router.get('/categories/:slug', async (req, res) => {
  const pf = await portfolioBySlug(req.params.slug);
  if (!pf) return res.status(404).json({ error: 'Tienda no encontrada' });
  const { rows } = await pool.query(
    `SELECT * FROM categories WHERE portfolio_id = $1 ORDER BY name`, [pf.id]);
  res.json(rows);
});

// Catálogo de billeteras por país (público: solo nombres)
router.get('/wallet-catalog', (_req, res) => res.json(catalog()));

// Configuración pública de la tienda (billetera, WhatsApp)
router.get('/config/:slug', async (req, res) => {
  const pf = await portfolioBySlug(req.params.slug);
  if (!pf) return res.status(404).json({ error: 'Tienda no encontrada' });
  const { rows: sets } = await pool.query(
    `SELECT key, value FROM settings WHERE portfolio_id = $1 AND key IN ('bags_label','shipping_template','help_template','theme','bags_icon','wallet')`, [pf.id]);
  const st: Record<string, string> = {};
  sets.forEach((r: any) => { st[r.key] = r.value; });
  res.json({
    id: pf.id, name: pf.name, slug: pf.slug,
    bre_b_key: pf.bre_b_key, wallet: effectiveWallet(st.wallet, pf.bre_b_key), whatsapp_number: pf.whatsapp_number,
    whatsapp_template: pf.whatsapp_template, order_prefix: pf.order_prefix,
    bags_label: (st.bags_label || '').trim() || 'Mis bolsitas',
    bags_icon: bagsIcon(st.bags_icon),
    theme: (() => { try { return st.theme ? cleanTheme(JSON.parse(st.theme)) : null; } catch { return null; } })(),
    ui_style: pf.ui_style === 'flat' ? 'flat' : 'glass',   // estilo si el tema no trae uno
  });
});

export default router;