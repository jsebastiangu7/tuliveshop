import { SMTPServer } from 'smtp-server';
import { SMTP_PASS, SMTP_PORT, SMTP_USER } from './env.js';

export interface ReceivedMail { from: string; to: string[]; raw: string; subject: string; html: string }

const qp = (s: string) => Buffer.from(
  s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
  'latin1').toString('utf8');

/** Encabezados codificados RFC 2047 (=?UTF-8?Q?...?= / =?UTF-8?B?...?=). */
const decodeWords = (v: string) => v
  .replace(/\?=\s+=\?/g, '?==?')
  .replace(/=\?UTF-8\?([QB])\?([^?]*)\?=/gi, (_m, enc: string, text: string) =>
    enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64').toString('utf8') : qp(text.replace(/_/g, ' ')));

/** Decodifica el cuerpo de un mensaje de una sola parte (nodemailer envía solo HTML). */
function decodeBody(raw: string): { subject: string; html: string } {
  const sep = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, sep).replace(/\r\n[ \t]+/g, ' ');
  let body = raw.slice(sep + 4);
  const header = (name: string) => new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(head)?.[1]?.trim() ?? '';
  const cte = header('Content-Transfer-Encoding').toLowerCase();
  if (cte === 'quoted-printable') {
    body = qp(body);
  } else if (cte === 'base64') {
    body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  }
  return { subject: decodeWords(header('Subject')), html: body };
}

/**
 * Servidor SMTP local en 587, sin STARTTLS y con AUTH en texto plano (allowInsecureAuth).
 * Los destinatarios en `rejectRecipients` se rechazan con 550 para simular un envío fallido.
 */
export async function startSmtp(port: number = SMTP_PORT) {
  const inbox: ReceivedMail[] = [];
  const rejectRecipients = new Set<string>();
  const server = new SMTPServer({
    secure: false,
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    authOptional: false,
    logger: false,
    onAuth(auth, _session, cb) {
      if (auth.username === SMTP_USER && auth.password === SMTP_PASS) return cb(null, { user: auth.username });
      cb(new Error('Invalid username or password'));
    },
    onRcptTo(address, _session, cb) {
      if (rejectRecipients.has(address.address.toLowerCase())) {
        return cb(Object.assign(new Error('Mailbox unavailable'), { responseCode: 550 }));
      }
      cb();
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        const raw = Buffer.concat(chunks).toString('latin1');
        inbox.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map(r => r.address),
          raw,
          ...decodeBody(raw),
        });
        cb();
      });
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = (server as unknown as { server: import('node:net').Server }).server.address();
  return {
    port: typeof address === 'object' && address ? address.port : port,
    inbox,
    rejectRecipients,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
