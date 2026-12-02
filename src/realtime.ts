import type { Server as SocketServer, Socket } from 'socket.io';
import { verifySession } from './middleware/auth.js';

/**
 * Tiempo real con salas separadas (antes cualquiera podía unirse a la sala de cualquier tienda
 * y escuchar sus abonos: montos, números de pedido e ids de clientes).
 *
 *   pf:<tienda>        público: solo avisos SIN datos ("cambió el stock"). Cualquiera puede unirse.
 *   pf:<tienda>:admin  administradores de esa tienda (sesión verificada). Abonos y reservas.
 *   user:<id>          un usuario con sesión verificada. Respuestas a SUS abonos.
 *
 * La sesión se toma del token enviado en el handshake (io({ auth: { token } })) o de la cookie `token`.
 */
let io: SocketServer | null = null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const room = {
  store: (pf: string) => `pf:${pf}`,
  admins: (pf: string) => `pf:${pf}:admin`,
  user: (id: string) => `user:${id}`,
};

function cookieToken(header: string | undefined): string | null {
  const m = /(?:^|;\s*)token=([^;]+)/.exec(header || '');
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

async function sessionOf(socket: Socket) {
  const auth = socket.handshake.auth as Record<string, unknown> | undefined;
  const token = (typeof auth?.token === 'string' && auth.token) || cookieToken(socket.handshake.headers.cookie);
  try { return await verifySession(token); } catch { return null; }   // misma verificación que la API (incluye revocación)
}

export function setupRealtime(server: SocketServer) {
  io = server;
  server.on('connection', async (socket) => {
    // Primero se registra el canal público (sin esperar a la base) y luego las salas privadas
    socket.on('join-portfolio', (portfolioId: unknown) => {
      if (typeof portfolioId === 'string' && UUID_RE.test(portfolioId)) socket.join(room.store(portfolioId));
    });
    const s = await sessionOf(socket);
    if (s) {
      socket.join(room.user(s.id));
      if (s.portfolio_id) {
        socket.join(room.store(s.portfolio_id));
        if (s.role === 'admin' || s.role === 'super_admin') socket.join(room.admins(s.portfolio_id));
      }
    }
  });
}

/** Aviso público de la tienda. NUNCA enviar aquí datos de clientes o pagos: cualquiera puede escucharlo. */
export function emitStore(portfolioId: string, event: string, payload: Record<string, never> = {}) {
  io?.to(room.store(portfolioId)).emit(event, payload);
}

/** Solo los administradores con sesión de esa tienda. */
export function emitAdmins(portfolioId: string, event: string, payload: any) {
  io?.to(room.admins(portfolioId)).emit(event, payload);
}

/** Solo un usuario con sesión (todas sus pestañas/dispositivos conectados). */
export function emitUser(userId: string, event: string, payload: any) {
  io?.to(room.user(userId)).emit(event, payload);
}
