import type { Request, Response, NextFunction } from 'express';

/**
 * Política estricta POR DEFECTO: el navegador PROHÍBE el código en línea (<script> sin src y onclick="...").
 * Si algún día se colara HTML malicioso, no se ejecutaría. El JavaScript de cada página vive en archivos .js
 * y los botones usan data-click="..." (ver public/actions.js).
 * Única excepción mientras se convierte: el panel del administrador (con y sin .html: express.static sirve ambas).
 */
const LEGACY_INLINE_PAGES = new Set(['/admin.html', '/admin']);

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
  // El panel del administrador aún usa onclick="..." y necesita 'unsafe-inline'; ahí todo texto de usuarios
  // se escapa (esc) y se limpia en el servidor.
  const scripts = LEGACY_INLINE_PAGES.has(req.path)
    ? "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; "
    : "script-src 'self' https://cdnjs.cloudflare.com; script-src-attr 'none'; ";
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
