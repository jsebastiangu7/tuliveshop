import type { Request, Response, NextFunction } from 'express';

/**
 * Páginas ya convertidas: todo su JavaScript vive en archivos .js (sin onclick="..." ni <script> en línea).
 * En ellas el navegador PROHÍBE el código en línea: si algún día se colara HTML malicioso, no se ejecutaría.
 * Al convertir otra página, agrégala aquí (con y sin .html: express.static sirve ambas).
 */
const STRICT_PAGES = new Set(['/client.html', '/client']);

export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  // Prevenir MIME sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Prevenir clickjacking (no permitir iframes)
  res.setHeader('X-Frame-Options', 'DENY');
  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Permissions policy (limitar APIs del navegador)
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  // Content Security Policy (solo recursos de confianza).
  // Las páginas aún no convertidas necesitan 'unsafe-inline' (usan onclick="..."); mientras tanto, todo texto
  // de usuarios se escapa (esc) y se limpia en el servidor.
  const scripts = STRICT_PAGES.has(req.path)
    ? "script-src 'self' https://cdnjs.cloudflare.com; script-src-attr 'none'; "
    : "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; ";
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    scripts +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://fonts.gstatic.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "img-src 'self' data: https:; " +
    `connect-src 'self' https://api.render.com ${(process.env.MEDIA_BASE_URL || '').replace(/\/+$/, '')};`
  );
  next();
}
