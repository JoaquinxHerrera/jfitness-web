// Mercado Pago simulado para las pruebas: un servidor en 127.0.0.1 que responde como la API de
// preferencias y la consulta de pagos. La tienda lo usa con MP_API_BASE, así ninguna prueba sale a
// internet ni usa credenciales reales. Guarda cada pedido que recibe para revisarlo.
import http from 'node:http';

// La cuenta de la tienda simulada (MP_COLLECTOR_ID de las pruebas)
export const COLLECTOR = '777000111';

export async function startMercadoPago(port) {
  // payments: pagos que existen, por número, como los devuelve GET /v1/payments/{id}
  const state = { mode: 'ok', paymentMode: 'ok', requests: [], created: 0, payments: new Map(), preferences: new Map() };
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
    const paymentMatch = request.method === 'GET' && request.url.match(/^\/v1\/payments\/(\d+)$/);
    if (paymentMatch) {
      if (state.paymentMode === 'error') return send(500, { message: 'internal_error' });
      const payment = state.payments.get(paymentMatch[1]);
      return payment ? send(200, payment) : send(404, { message: 'Payment not found' });
    }
    // Búsquedas y preferencias que usa el Cron (etapa B), con la forma observada en el sandbox
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/v1/payments/search') {
      const found = [...state.payments.values()].filter((item) => item.external_reference === url.searchParams.get('external_reference'));
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 30);
      return send(200, { paging: { total: found.length, offset, limit }, results: found.slice(offset, offset + limit) });
    }
    if (request.method === 'GET' && url.pathname === '/checkout/preferences/search') {
      const elements = [...state.preferences.values()].filter((item) => item.external_reference === url.searchParams.get('external_reference'));
      return send(200, { elements, total: elements.length, next_offset: elements.length });
    }
    const preferenceMatch = request.method === 'GET' && url.pathname.match(/^\/checkout\/preferences\/([A-Za-z0-9-]+)$/);
    if (preferenceMatch) {
      const stored = state.preferences.get(preferenceMatch[1]);
      return stored ? send(200, stored) : send(404, { message: 'not found' });
    }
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
    // Un pago de la cuenta de la tienda, con los campos que usa la tienda y datos del pagador que no debe usar
    addPayment(id, { order, amount, status = 'approved', detail = 'accredited', currency = 'ARS', collector = Number(COLLECTOR) }) {
      const now = new Date().toISOString();
      state.payments.set(String(id), {
        id: Number(id), status, status_detail: detail, transaction_amount: amount, transaction_amount_refunded: 0, currency_id: currency,
        collector_id: collector, external_reference: order, date_approved: status === 'approved' ? now : null, date_last_updated: now,
        payer: { email: 'pagador@example.com' },
      });
    },
    reset() {
      state.mode = 'ok';
      state.paymentMode = 'ok';
      state.requests.length = 0;
      state.created = 0;
      state.payments.clear();
      state.preferences.clear();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
