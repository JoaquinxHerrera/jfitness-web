// Resend simulado para las pruebas (etapa D): un servidor en 127.0.0.1 que responde como POST /emails.
// La tienda lo usa con RESEND_API_BASE, así ninguna prueba sale a internet ni usa una clave real.
// Imita la idempotencia documentada: la misma Idempotency-Key con el mismo cuerpo devuelve la misma
// respuesta sin entregar otra vez; con otro cuerpo, 409 invalid_idempotent_request.
// Guarda cada pedido recibido y cada entrega para revisarlos.
import { createHash } from 'node:crypto';
import http from 'node:http';

export async function startResend(port = 0) {
  // mode: 'ok' | 'error' (responde status y name) | 'hang' (no responde) | 'drop' (corta la conexión)
  // | 'bad-json' (entrega, pero responde 200 con un cuerpo que no es JSON) | 'no-id' (entrega, pero
  // responde 200 sin id) | 'bad-id' (entrega, pero responde 200 con un id que no tiene la forma esperada)
  const state = { mode: 'ok', status: 500, name: 'application_error', requests: [], delivered: [], keys: new Map(), delayMs: 0 };
  const sockets = new Set();
  let counter = 0;
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    const key = request.headers['idempotency-key'] ?? null;
    state.requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization ?? null, key, body });
    const send = (status, data) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(typeof data === 'string' ? data : JSON.stringify(data));
    };
    if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    if (state.mode === 'hang') return;
    if (state.mode === 'drop') return request.socket.destroy();
    if (request.method !== 'POST' || request.url !== '/emails') return send(404, { statusCode: 404, name: 'not_found', message: 'not found' });
    if (state.mode === 'error') return send(state.status, { statusCode: state.status, name: state.name, message: 'simulado' });
    // Las respuestas 200 sin un id válido igual entregan y guardan la clave, como si solo se hubiera
    // perdido o deformado la respuesta
    const reply = (id) => {
      if (state.mode === 'bad-json') return send(200, 'no es json');
      if (state.mode === 'no-id') return send(200, {});
      if (state.mode === 'bad-id') return send(200, { id: 'id con espacios' });
      return send(200, { id });
    };
    const hash = createHash('sha256').update(raw).digest('hex');
    if (key) {
      const previous = state.keys.get(key);
      if (previous && previous.hash !== hash) return send(409, { statusCode: 409, name: 'invalid_idempotent_request', message: 'simulado' });
      if (previous) return reply(previous.id);
    }
    counter += 1;
    const id = `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    if (key) state.keys.set(key, { hash, id });
    state.delivered.push({ id, key, body });
    return reply(id);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    state,
    reset() { Object.assign(state, { mode: 'ok', status: 500, name: 'application_error', requests: [], delivered: [], keys: new Map(), delayMs: 0 }); },
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}
