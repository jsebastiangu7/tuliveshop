// Convierte en DESCUENTOS los abonos antiguos registrados con la referencia «PANDALA KAWAII»
// (se usaba para notas crédito / descuentos antes de existir «Descuento aplicado»).
//
//   npm run migrate:pk-discounts            → solo MUESTRA lo que convertiría (no cambia nada)
//   npm run migrate:pk-discounts -- --apply → convierte (en una transacción: todo o nada)
//
// Efecto: el saldo y el estado de cada pedido NO cambian (abono y descuento bajan el saldo igual).
// Lo que cambia es el reporte: esos valores dejan de contar como dinero cobrado y pasan a restar ventas.
// Usa la misma conexión que el servidor (DATABASE_URL o DB_*). Haz una copia de seguridad antes de --apply.
import { pool } from '../src/db.js';

const apply = process.argv.includes('--apply');
const MATCH = `regexp_replace(lower(coalesce(p.reference, '')), '[^0-9a-z]', '', 'g') = 'pandalakawaii'`;

const { rows } = await pool.query(
  `SELECT p.id, p.portfolio_id, p.order_id, p.amount::float AS amount, to_char(p.payment_date, 'YYYY-MM-DD') AS fecha, p.note, o.order_number
     FROM payments p JOIN orders o ON o.id = p.order_id WHERE ${MATCH} ORDER BY p.payment_date`);
const total = rows.reduce((a: number, r: any) => a + r.amount, 0);
console.log(`Abonos con referencia «PANDALA KAWAII»: ${rows.length} · total $${Math.round(total).toLocaleString('es-CO')}`);
rows.slice(0, 50).forEach((r: any) => console.log(`  ${r.fecha}  ${r.order_number}  $${Math.round(r.amount).toLocaleString('es-CO')}`));
if (rows.length > 50) console.log(`  … y ${rows.length - 50} más`);

if (!apply) {
  console.log('\nNo se cambió nada. Para convertirlos: npm run migrate:pk-discounts -- --apply');
} else if (rows.length) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    for (const r of rows) {
      await db.query(
        `INSERT INTO order_discounts (portfolio_id, order_id, amount, note, discount_date) VALUES ($1, $2, $3, $4, $5)`,
        [r.portfolio_id, r.order_id, r.amount, ('Convertido de abono «PANDALA KAWAII»' + (r.note ? ' · ' + r.note : '')).slice(0, 200), r.fecha]);
      await db.query(`DELETE FROM payments WHERE id = $1`, [r.id]);
    }
    await db.query('COMMIT');
    console.log(`\n✔ ${rows.length} abono(s) convertidos en descuentos.`);
  } catch (e) {
    await db.query('ROLLBACK');
    console.error('\n❌ No se convirtió nada:', e);
    process.exitCode = 1;
  } finally { db.release(); }
}
await pool.end();
