import express from 'express';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import authRoutes from '../../src/routes/auth.js';

/**
 * App mínima con solo /api/auth (sin socket.io, sin authLimiter global, sin ensureSchema/listen de index.ts).
 * 'trust proxy' = loopback: cada test manda su propio X-Forwarded-For para no chocar con el
 * límite de 6 solicitudes/hora por IP de las rutas de recuperación.
 */
export async function startApp() {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRoutes);
  const server: Server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let ipSeq = 0;
  /** POST JSON; cada llamada usa una IP distinta salvo que se indique `ip`. */
  async function post(path: string, body: unknown, opts: { ip?: string } = {}) {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': opts.ip ?? `10.0.0.${++ipSeq}` },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* respuesta no JSON */ }
    return { status: res.status, body: json, headers: res.headers };
  }
  async function get(path: string) {
    const res = await fetch(base + path);
    return { status: res.status, body: await res.json() as any };
  }
  return { base, post, get, close: () => new Promise<void>(r => server.close(() => r())) };
}
