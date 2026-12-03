import express from 'express';
import { blockHiddenForClients } from './utils/hidden.js';
import cors from 'cors';
import path from 'node:path';
import { createServer } from 'http';
import { Server } from 'socket.io';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import { pool } from './db.js';
import { securityHeaders } from './middleware/security.js';
import { authLimiter, apiLimiter } from './middleware/rateLimit.js';
import { setupRealtime, emitStore } from './realtime.js';
import type { AuthRequest } from './middleware/auth.js';
import { expireStaleDrafts } from './services/inventory.js';
import { encryptLegacyDocuments } from './utils/docCrypto.js';
import authRoutes from './routes/auth.js';
import productRoutes from './routes/products.js';
import orderRoutes from './routes/orders.js';
import reservationRoutes from './routes/reservations.js';
import pushRoutes from './routes/push.js';
import adminRoutes from './routes/admin.js';
import superRoutes from './routes/super.js';
import { ensureSchema } from './schema.js';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: process.env.CLIENT_URL || 'http://localhost:3000', credentials: true },
});
setupRealtime(io);

app.use(cors({ origin: process.env.CLIENT_URL || 'http://localhost:3000', credentials: true }));
app.use(securityHeaders); // ← Solo una vez
// Tamaño máximo del cuerpo: 1 MB en general (antes 25 MB en TODAS las rutas: facilita saturar el servidor).
// Solo las rutas que reciben archivos tienen más (el primer parser que lee el cuerpo gana; los siguientes lo saltan).
app.use('/api/admin/import-json', express.json({ limit: '25mb' }));   // copia completa de la tienda
app.use('/api/admin/settings', express.json({ limit: '15mb' }));      // logo y marca de agua de la factura
app.use('/api/super', express.json({ limit: '8mb' }));                // documento de identidad (5 MB en base64)
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Tiempo real: un cambio en bolsitas avisa a los navegadores de ESA tienda (aviso sin datos)
app.use('/api/orders', (req, res, next) => {
  res.on('finish', () => {
    const pf = (req as AuthRequest).user?.portfolio_id;   // lo pone `authenticate` en la ruta
    if (pf && res.statusCode < 400 && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) emitStore(pf, 'stock-updated');
  });
  next();
});

app.use('/api/orders', blockHiddenForClients);
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/orders/reservations', reservationRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/push', apiLimiter, pushRoutes);
app.use('/api/admin', apiLimiter, adminRoutes);
app.use('/api/super', superRoutes);

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'PostgreSQL conectada ✓', fecha: new Date().toISOString() });
  } catch {
    res.status(500).json({ status: 'error', db: 'sin conexión' });
  }
});

// robots.txt según el dominio: tuliveshop.com (landing) se indexa; app.tuliveshop.com (la aplicación) no.
app.get('/robots.txt', (req, res) => {
  const host = String(req.hostname || '').toLowerCase();
  res.type('text/plain').setHeader('Cache-Control', 'public, max-age=3600');
  if (host.startsWith('app.')) {
    return res.send('# app.tuliveshop.com es la aplicación: no se indexa (el sitio público es tuliveshop.com)\nUser-agent: *\nDisallow: /\n');
  }
  res.send('# tuliveshop.com: sitio público\nUser-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: https://tuliveshop.com/sitemap.xml\n');
});

app.get('/', (req, res) => {
  const file = req.query.t ? 'index.html' : 'landing.html';
  res.setHeader('Cache-Control', 'no-cache'); // el navegador revalida siempre: tras publicar se ve la versión nueva
  res.sendFile(path.join(process.cwd(), 'public', file));
});

app.use(express.static(path.join(process.cwd(), 'public'), {
  index: false, // No permite listar el contenido de la carpeta
  dotfiles: 'deny', // Bloquea el acceso a archivos que empiezan con punto (.env, .git)
  extensions: ['html', 'js', 'css', 'png', 'jpg', 'jpeg', 'svg', 'ico', 'webp'], // Solo sirve estos tipos
  setHeaders: (res, path) => {
    if (path.endsWith('.js') || path.endsWith('.css') || path.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache'); // Revalida siempre (ETag): evita que el celular use un JS/CSS viejo tras actualizar
    }
  }
}));

// Bolsitas en borrador vencidas → se liberan cada minuto (sin esperar a que el cliente vuelva)
async function sweepDrafts() {
  try {
    for (const pf of await expireStaleDrafts()) emitStore(pf, 'stock-updated');
  } catch (e: any) { console.error('⚠ No se pudieron vencer las bolsitas:', e.message); }
}

// Errores no atendidos (JSON mal formado, cuerpo demasiado grande, fallos inesperados): respuesta JSON sin detalles internos
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'El archivo o los datos son demasiado grandes.' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Datos inválidos.' });
  console.error('[error no atendido]', err);
  res.status(500).json({ error: 'Error del servidor. Intenta de nuevo.' });
});

const PORT = Number(process.env.PORT) || 3001;
// Si el esquema no se puede preparar, el servidor NO arranca (antes arrancaba igual con la base a medias).
// En Render el despliegue falla y sigue funcionando la versión anterior; el motivo queda en el log.
ensureSchema()
  .then(() => {
    httpServer.listen(PORT, () => console.log(`🚀 Servidor en http://localhost:${PORT}`));
    void sweepDrafts();
    encryptLegacyDocuments().catch((e) => console.error('⚠ No se pudieron cifrar los documentos:', e.message));
    setInterval(sweepDrafts, Number(process.env.DRAFT_SWEEP_MS) || 60 * 1000).unref();   // DRAFT_SWEEP_MS solo para pruebas
  })
  .catch((e) => {
    console.error('❌ No se pudo preparar el esquema de la base de datos. El servidor no arranca:', e);
    process.exit(1);
  });
