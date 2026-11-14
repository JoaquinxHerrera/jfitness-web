// Mercado Pago simulado para las pruebas: un servidor en 127.0.0.1 que responde como la API de
// preferencias. La tienda lo usa con MP_API_BASE, así ninguna prueba sale a internet ni usa
// credenciales reales. Guarda cada pedido que recibe para revisarlo.
import http from 'node:http';

export async function startMercadoPago(port) {
  const state = { mode: 'ok', requests: [], created: 0 };
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    state.requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization ?? null, body });
    const send = (status, data) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (request.method !== 'POST' || request.url !== '/checkout/preferences') return send(404, { message: 'not found' });
    const preference = () => {
      state.created += 1;
      const id = `123456-pref-${state.created}`;
      return { id, init_point: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}` };
    };
    switch (state.mode) {
      case 'error': return send(500, { message: 'internal_error' });
      case 'unauthorized': return send(401, { message: 'invalid access token' });
      case 'incomplete': return send(201, { id: 'sin-direccion' });
      case 'foreign': return send(201, { id: 'ajena', init_point: 'https://otro.example/pagar' });
      case 'slow': return setTimeout(() => send(201, preference()), 12_000);
      // Cada respuesta tarda 1,5 s y se numera al llegar el pedido: el primero que llega es pref-1
      case 'delayed': {
        const created = preference();
        return setTimeout(() => send(201, created), 1_500);
      }
      default: return send(201, preference());
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    state,
    base: `http://127.0.0.1:${port}`,
    reset() {
      state.mode = 'ok';
      state.requests.length = 0;
      state.created = 0;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
