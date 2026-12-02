import type { Response } from 'express';

/**
 * Error inesperado del servidor: el detalle (SQL, nombres de tablas, rutas) va SOLO al log;
 * el usuario recibe un mensaje genérico. Un dato repetido (restricción única) se informa como 409.
 */
export function serverError(res: Response, e: any, label = 'Error del servidor') {
  console.error(`[${label}]`, e);
  if (e?.code === '23505') return res.status(409).json({ error: 'Ya existe un registro con esos datos. Revisa y vuelve a intentar.' });
  return res.status(500).json({ error: `${label}. Intenta de nuevo.` });
}
