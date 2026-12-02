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
app.use(express.json({ limit: '25mb' }));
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

app.get('/', (req, res) => {
  const file = req.query.t ? 'index.html' : 'landing.html';
  res.sendFile(path.join(process.cwd(), 'public', file));
});

app.use(express.static(path.join(process.cwd(), 'public'), {
  index: false, // No permite listar el contenido de la carpeta
  dotfiles: 'deny', // Bloquea el acceso a archivos que empiezan con punto (.env, .git)
  extensions: ['html', 'js', 'css', 'png', 'jpg', 'jpeg', 'svg', 'ico', 'webp'], // Solo sirve estos tipos
  setHeaders: (res, path) => {
    if (path.endsWith('.js') || path.endsWith('.css')) {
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

const PORT = Number(process.env.PORT) || 3001;
ensureSchema()
  .catch((e) => console.error('⚠ No se pudo verificar el esquema:', e.message))
  .finally(() => {
    httpServer.listen(PORT, () => console.log(`🚀 Servidor en http://localhost:${PORT}`));
    void sweepDrafts();
    setInterval(sweepDrafts, Number(process.env.DRAFT_SWEEP_MS) || 60 * 1000).unref();   // DRAFT_SWEEP_MS solo para pruebas
  });
