// Cloudflare Access simulado para las pruebas (etapa E1): claves RSA generadas en cada corrida, un
// servidor en 127.0.0.1 que publica las públicas como /cdn-cgi/access/certs y tokens firmados como los de
// Access. Ninguna prueba usa una cuenta ni un token reales.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import http from 'node:http';

export const TEAM = 'https://equipo-prueba.cloudflareaccess.com';
export const AUD = createHash('sha256').update('aud-de-prueba').digest('hex');
export const HOST = 'admin.panel-prueba.test';

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export function newKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

// Token como el de Access: claims por omisión válidos; header y claims se pueden cambiar por prueba
export function token(key, { claims = {}, header = {}, now = Date.now(), signWith } = {}) {
  const seconds = Math.floor(now / 1000);
  const head = b64({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header });
  const body = b64({ aud: [AUD], email: 'admin@example.com', exp: seconds + 600, iat: seconds - 5, nbf: seconds - 5, iss: TEAM, type: 'app',
    identity_nonce: 'n', sub: 'usuario', country: 'AR', ...claims });
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), (signWith ?? key).privateKey).toString('base64url');
  return `${head}.${body}.${signature}`;
}

export async function startAccess(keys) {
  const state = { keys, requests: 0, mode: 'ok' };
  const server = http.createServer((request, response) => {
    state.requests += 1;
    if (state.mode === 'error' || request.url !== '/cdn-cgi/access/certs') {
      response.writeHead(500, { 'content-type': 'application/json' });
      return response.end('{}');
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: state.keys.map((key) => key.jwk), public_cert: {}, public_certs: [] }));
  });
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    certsUrl: `http://127.0.0.1:${server.address().port}/cdn-cgi/access/certs`,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

// Entorno del panel en modo Access, con la base de prueba
export const accessEnv = (db, certsUrl, fields = {}) => ({
  DB: db, AUTH_MODE: 'access', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ADMIN_ACCESS_EMAILS: 'admin@example.com', ADMIN_HOST: HOST,
  ACCESS_CERTS_URL: certsUrl, SESSION_SECRET: 'secreto-de-sesion-de-prueba-0123456789', ...fields,
});
