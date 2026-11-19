// Pruebas de la etapa B sin Worker: plazos, firma y bandeja de avisos, y la corrida del Cron (reservas,
// presupuesto, hora límite, búsquedas y reverificaciones) contra SQLite en memoria con las migraciones
// reales y un Mercado Pago simulado en memoria. Ninguna sale a internet.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { handleNotification, validSignature } from '../../src/lib/notifications.ts';
import { CALL_LIMIT, runReconciliation } from '../../src/lib/reconcile.ts';
import { NEVER, needsClosure, orderNextCheck, paymentNextCheck } from '../../src/lib/schedule.ts';
import { memoryD1 } from './d1-memory.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-11-18T12:00:00.000Z');
const iso = (time) => new Date(time).toISOString();
const dbTime = (time) => iso(time).slice(0, 19).replace('T', ' ');
const SECRET = 'clave-de-avisos-de-prueba';

// Mercado Pago en memoria: pagos, búsqueda de pagos y preferencias, con cada llamada anotada
function fakeMercadoPago() {
  const mp = { payments: new Map(), preferences: new Map(), calls: [], failures: new Set() };
  mp.fetch = async (input) => {
    const url = new URL(String(input));
    mp.calls.push(url.pathname + url.search);
    await new Promise((resolve) => setImmediate(resolve));
    const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if ([...mp.failures].some((path) => url.pathname.startsWith(path))) return json(500, { message: 'falla simulada' });
    const payment = url.pathname.match(/^\/v1\/payments\/(\d+)$/);
    if (payment) return mp.payments.has(payment[1]) ? json(200, mp.payments.get(payment[1])) : json(404, {});
    if (url.pathname === '/v1/payments/search') {
      const all = [...mp.payments.values()].filter((item) => item.external_reference === url.searchParams.get('external_reference'));
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return json(200, { paging: { total: all.length, offset, limit }, results: all.slice(offset, offset + limit) });
    }
    if (url.pathname === '/checkout/preferences/search') {
      return json(200, { elements: [...mp.preferences.values()].filter((item) => item.external_reference === url.searchParams.get('external_reference')), total: 0, next_offset: 0 });
    }
    const preference = url.pathname.match(/^\/checkout\/preferences\/([A-Za-z0-9-]+)$/);
    if (preference) return mp.preferences.has(preference[1]) ? json(200, mp.preferences.get(preference[1])) : json(404, {});
    return json(404, {});
  };
  mp.addPayment = (id, order, fields = {}) => mp.payments.set(String(id), {
    id: Number(id), status: 'approved', status_detail: 'accredited', transaction_amount: 10, transaction_amount_refunded: 0, currency_id: 'ARS',
    collector_id: 777, external_reference: order, date_created: iso(T0 - HOUR), date_approved: iso(T0 - HOUR), date_last_updated: iso(T0 - HOUR), ...fields,
  });
  mp.paymentQueries = (id) => mp.calls.filter((call) => call === `/v1/payments/${id}`).length;
  return mp;
}

let orderNumber = 0;
function addOrder(store, { created = T0 - HOUR, preference = null, closed = null, next = null } = {}) {
  orderNumber += 1;
  const id = orderNumber.toString(16).padStart(32, 'a');
  store.db.prepare(`INSERT INTO orders (id, buyer_email, total_cents, access_token_hash, created_at, checkout_expires_at, mp_preference_id,
    preference_closed_verified_at, next_check_at) VALUES (?, 'a@b.co', 1000, ?, ?, ?, ?, ?, ?)`)
    .run(id, `h${id}`, dbTime(created), dbTime(created + DAY), preference, closed, next);
  store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, 'guia', 'Guía', 1000)").run(`i${id}`, id);
  return id;
}

const setup = () => {
  const store = memoryD1();
  const mp = fakeMercadoPago();
  const config = { token: 'TEST-token', api: 'http://127.0.0.1:1', siteUrl: null, collectorId: '777', fetch: mp.fetch };
  return { ...store, mp, config };
};

describe('Plazos', () => {
  test('Pedidos: 15 minutos, 6 horas, diaria y semanal; fin a los 30 días del cierre verificado', () => {
    const order = { createdAt: T0, expiresAt: T0 + DAY, closedAt: null };
    const after = (now) => Date.parse(orderNextCheck(now, order)) - now;
    assert.equal(after(T0 + HOUR), 15 * MIN);
    assert.equal(after(T0 + DAY + HOUR), 15 * MIN);
    assert.equal(after(T0 + 3 * DAY), 6 * HOUR);
    assert.equal(after(T0 + 10 * DAY), DAY);
    assert.equal(after(T0 + 40 * DAY), 7 * DAY);
    assert.equal(needsClosure(T0 + HOUR, order), false);
    assert.equal(needsClosure(T0 + DAY, order), true);
    // Con el cierre verificado: diaria hasta C + 30 días y después termina
    const closed = { ...order, closedAt: T0 + 2 * DAY };
    assert.equal(needsClosure(T0 + 3 * DAY, closed), false);
    assert.equal(Date.parse(orderNextCheck(T0 + 31 * DAY, closed)) - (T0 + 31 * DAY), DAY);
    assert.equal(orderNextCheck(T0 + 32 * DAY, closed), NEVER);
  });

  test('Pagos: según su estado, y nunca más los finales', () => {
    const at = (fields, now = T0) => {
      const next = paymentNextCheck(now, { statusDetail: null, dateCreated: iso(T0 - HOUR), dateApproved: iso(T0 - HOUR), updatedAt: iso(T0 - HOUR), ...fields });
      return next === NEVER ? NEVER : Date.parse(next) - now;
    };
    assert.equal(at({ status: 'in_process' }), 15 * MIN);
    assert.equal(at({ status: 'pending' }, T0 + 3 * DAY), HOUR);
    assert.equal(at({ status: 'in_mediation' }), 15 * MIN);
    assert.equal(at({ status: 'approved' }), DAY);
    assert.equal(at({ status: 'approved' }, T0 + 60 * DAY), 7 * DAY);
    assert.equal(at({ status: 'approved' }, T0 + 200 * DAY), 30 * DAY);
    assert.equal(at({ status: 'approved' }, T0 + 400 * DAY), NEVER);
    assert.equal(at({ status: 'charged_back', statusDetail: 'in_process' }, T0 + 900 * DAY), 7 * DAY);
    assert.equal(at({ status: 'charged_back', statusDetail: 'settled' }), 30 * DAY);
    assert.equal(at({ status: 'charged_back', statusDetail: 'settled' }, T0 + 400 * DAY), NEVER);
    for (const status of ['refunded', 'rejected', 'cancelled']) assert.equal(at({ status }), NEVER, status);
  });
});

describe('Avisos', () => {
  const sign = (dataId, requestId, ts = '1700000000', secret = SECRET) =>
    `ts=${ts},v1=${createHmac('sha256', secret).update(`id:${dataId};request-id:${requestId};ts:${ts};`).digest('hex')}`;
  const notice = (dataId, { signature, requestId = 'req-1', body, type = 'payment' } = {}) => new Request(`https://tienda.example/api/mp/aviso?data.id=${dataId}&type=${type}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': requestId, ...(signature === null ? {} : { 'x-signature': signature ?? sign(dataId, requestId) }) },
    body: JSON.stringify(body ?? { id: 900001, type, action: 'payment.updated', data: { id: dataId } }),
  });

  test('La firma se valida con la clave secreta, el número de pago, el pedido de Mercado Pago y la hora', async () => {
    assert.equal(await validSignature(SECRET, sign('123', 'r'), 'r', '123'), true);
    assert.equal(await validSignature('otra-clave', sign('123', 'r'), 'r', '123'), false);
    assert.equal(await validSignature(SECRET, sign('123', 'r'), 'r', '124'), false);
    assert.equal(await validSignature(SECRET, sign('123', 'r'), 'otro', '123'), false);
    assert.equal(await validSignature(SECRET, sign('123', 'r', '1700000001'), 'r', '123'), true);
    for (const header of [null, '', 'v1=abc', 'ts=1,v1=zz', `ts=x,${sign('123', 'r').split(',')[1]}`]) {
      assert.equal(await validSignature(SECRET, header, 'r', '123'), false, String(header));
    }
    assert.equal(await validSignature('', sign('123', 'r', '1', ''), 'r', '123'), false);
  });

  test('Un aviso firmado se guarda, se confirma con Mercado Pago y no se repite', async () => {
    const env = setup();
    const { d1, rows, mp, config } = env;
    mp.addPayment('5001', addOrder(env));
    assert.equal(await handleNotification(d1, config, SECRET, notice('5001'), T0), 200);
    assert.deepEqual(rows("SELECT id, source, payment_id, attempts, processed_at IS NOT NULL AS processed, lease_run FROM payment_notifications"),
      [{ id: 'aviso:900001', source: 'aviso', payment_id: '5001', attempts: 0, processed: 1, lease_run: null }]);
    assert.deepEqual(rows('SELECT status FROM orders'), [{ status: 'paid' }]);
    assert.deepEqual(rows("SELECT source, kind FROM payment_events"), [{ source: 'aviso', kind: 'pago' }]);
    // El mismo aviso otra vez: 200 sin volver a consultar
    assert.equal(await handleNotification(d1, config, SECRET, notice('5001'), T0), 200);
    assert.equal(mp.paymentQueries('5001'), 1);
  });

  test('Sin firma, con firma inválida, sin clave o que no es de un pago: 401 y no se guarda nada', async () => {
    const { d1, rows, mp, config } = setup();
    for (const [name, request, secret, cfg] of [
      ['sin firma', notice('5001', { signature: null }), SECRET, config],
      ['firma de otra clave', notice('5001', { signature: sign('5001', 'req-1', '1', 'otra') }), SECRET, config],
      ['firma de otro pago', notice('5001', { signature: sign('5002', 'req-1') }), SECRET, config],
      ['sin clave configurada', notice('5001'), undefined, config],
      ['sin credenciales de Mercado Pago', notice('5001'), SECRET, null],
      ['aviso de otro tipo', notice('5001', { type: 'merchant_order' }), SECRET, config],
      ['cuerpo con otro pago', notice('5001', { body: { id: 1, type: 'payment', data: { id: '5002' } } }), SECRET, config],
    ]) {
      assert.equal(await handleNotification(d1, cfg, secret, request, T0), 401, name);
    }
    assert.equal(rows('SELECT count(*) AS n FROM payment_notifications')[0].n, 0);
    assert.equal(mp.calls.length, 0);
  });

  test('Si falla, responde 500 y suma un intento que nunca baja; si la base no responde, 500', async () => {
    const { d1, db, rows, mp, config } = setup();
    mp.failures.add('/v1/payments/');
    assert.equal(await handleNotification(d1, config, SECRET, notice('5001'), T0), 500);
    // El reintento de Mercado Pago lo vuelve a procesar: la falla liberó la reserva
    assert.equal(await handleNotification(d1, config, SECRET, notice('5001'), T0 + MIN), 500);
    assert.equal(mp.paymentQueries('5001'), 2);
    assert.deepEqual(rows('SELECT attempts, processed_at, lease_run, last_error FROM payment_notifications'),
      [{ attempts: 2, processed_at: null, lease_run: null, last_error: 'respondió 500' }]);
    assert.throws(() => rows("UPDATE payment_notifications SET attempts = 0"), /attempts no baja/);
    // Reservado por el Cron: 200 sin consultar, lo termina el Cron
    db.prepare("UPDATE payment_notifications SET lease_run = 'cron-x', next_check_at = ?").run(iso(T0 + 30 * MIN));
    assert.equal(await handleNotification(d1, config, SECRET, notice('5001'), T0 + 2 * MIN), 200);
    assert.equal(mp.paymentQueries('5001'), 2);
    const broken = { ...d1, prepare: () => { throw new Error('D1 no responde'); } };
    assert.equal(await handleNotification(broken, config, SECRET, notice('5003'), T0), 500);
  });
});

describe('Corrida del Cron', () => {
  test('Toma pedidos y pagos sin agendar (anteriores a la etapa B), los revisa y los agenda', async () => {
    const env = setup();
    const order = addOrder(env);
    // Un pago guardado en la etapa A, en proceso y sin next_check_at
    env.db.prepare(`INSERT INTO payments (payment_id, order_id, status, status_detail, amount_cents, currency, valid, mp_updated_at)
      VALUES ('7001', ?, 'in_process', 'pending_contingency', 1000, 'ARS', 1, ?)`).run(order, iso(T0 - HOUR));
    env.mp.addPayment('7001', order, { status: 'in_process', status_detail: 'pending_contingency', date_last_updated: iso(T0 - HOUR) });
    const summary = await runReconciliation(env.d1, env.config, { now: () => T0 });
    assert.deepEqual([summary.payments, summary.orders, summary.errors], [1, 1, []]);
    const [payment] = env.rows("SELECT next_check_at, lease_run FROM payments WHERE payment_id = '7001'");
    assert.deepEqual(payment, { next_check_at: iso(T0 + 15 * MIN), lease_run: null });
    const [stored] = env.rows('SELECT next_check_at, lease_run, search_offset FROM orders');
    assert.deepEqual(stored, { next_check_at: iso(T0 + 15 * MIN), lease_run: null, search_offset: 0 });
    // El mismo momento otra vez: nada vencido, solo reservar y liberar
    const again = await runReconciliation(env.d1, env.config, { now: () => T0 });
    assert.deepEqual([again.payments, again.orders, again.calls], [0, 0, 2]);
  });

  test('La búsqueda manda los pagos nuevos a la bandeja; la corrida siguiente los confirma', async () => {
    const env = setup();
    const order = addOrder(env);
    env.mp.addPayment('8001', order);
    env.mp.addPayment('8002', order, { status: 'rejected', status_detail: 'cc_rejected_other_reason', date_approved: null });
    env.db.prepare(`INSERT INTO payments (payment_id, order_id, status, amount_cents, currency, valid, mp_updated_at, next_check_at)
      VALUES ('8002', ?, 'rejected', 1000, 'ARS', 1, ?, ?)`).run(order, iso(T0 - HOUR), NEVER);
    const first = await runReconciliation(env.d1, env.config, { now: () => T0 });
    assert.equal(first.queued, 1);
    // El pago ya guardado no se encola ni se consulta desde la búsqueda
    assert.deepEqual(env.rows('SELECT id, source FROM payment_notifications'), [{ id: 'busqueda:8001', source: 'busqueda' }]);
    assert.equal(env.mp.paymentQueries('8001'), 0);
    const second = await runReconciliation(env.d1, env.config, { now: () => T0 + MIN });
    assert.equal(second.entries, 1);
    assert.deepEqual(env.rows("SELECT status FROM orders"), [{ status: 'paid' }]);
    assert.deepEqual(env.rows("SELECT source FROM payment_events WHERE mp_payment_id = '8001'"), [{ source: 'busqueda' }]);
    assert.deepEqual(env.rows("SELECT processed_at IS NOT NULL AS processed FROM payment_notifications"), [{ processed: 1 }]);
  });

  test('Nunca pasa de 47 llamadas, siempre avanza y libera lo que no llegó a procesar', async () => {
    const env = setup();
    const orders = Array.from({ length: 30 }, () => addOrder(env));
    for (const [index, order] of orders.entries()) env.mp.addPayment(String(9000 + index), order);
    let runs = 0;
    for (; runs < 10; runs += 1) {
      const pending = env.rows("SELECT count(*) AS n FROM orders WHERE next_check_at IS NULL OR next_check_at <= ?", iso(T0 + runs * MIN))[0].n;
      const queued = env.rows("SELECT count(*) AS n FROM payment_notifications WHERE processed_at IS NULL")[0].n;
      if (pending === 0 && queued === 0) break;
      const callsBefore = env.state.calls + env.mp.calls.length;
      const summary = await runReconciliation(env.d1, env.config, { now: () => T0 + runs * MIN });
      assert.ok(summary.calls <= CALL_LIMIT, `corrida ${runs}: ${summary.calls}`);
      assert.equal(env.state.calls + env.mp.calls.length - callsBefore, summary.calls, 'el contador ve todas las llamadas');
      assert.ok(summary.entries + summary.payments + summary.orders >= 1, 'avance mínimo');
      assert.equal(env.rows('SELECT count(*) AS n FROM orders WHERE lease_run IS NOT NULL')[0].n, 0, 'sin reservas colgadas');
    }
    assert.ok(runs > 1, 'el trabajo se reparte entre corridas');
    assert.deepEqual(env.rows("SELECT DISTINCT status FROM orders"), [{ status: 'paid' }]);
    // Con un presupuesto mínimo: reserva solo lo que puede procesar (una unidad) y el resto sigue vencido
    const tiny = setup();
    addOrder(tiny);
    addOrder(tiny);
    const summary = await runReconciliation(tiny.d1, tiny.config, { now: () => T0, limit: 4 });
    assert.deepEqual([summary.orders, summary.calls], [1, 4]);
    assert.equal(tiny.rows('SELECT count(*) AS n FROM orders WHERE lease_run IS NULL AND next_check_at IS NULL')[0].n, 1);
  });

  test('Escenarios de la sección 9: solo búsquedas, 22 unidades en 46 llamadas; solo bandeja con fallas, 15 en 47', async () => {
    const searches = setup();
    for (let index = 0; index < 30; index += 1) addOrder(searches);
    const first = await runReconciliation(searches.d1, searches.config, { now: () => T0 });
    assert.deepEqual([first.orders, first.pages, first.calls], [22, 22, 46]);
    // Bandeja en el peor caso: la consulta responde pero el batch que guarda falla, así que cada entrada
    // usa sus 3 llamadas (consulta, batch y anotar el intento)
    const inbox = setup();
    for (let index = 0; index < 20; index += 1) {
      inbox.db.prepare("INSERT INTO payment_notifications (id, source, payment_id) VALUES (?, 'busqueda', ?)").run(`busqueda:${9300 + index}`, String(9300 + index));
      inbox.mp.addPayment(String(9300 + index), 'f'.repeat(32));
    }
    // Solo fallan los batch que guardan un pago (los de reservar y liberar tienen 3 sentencias)
    const failing = { ...inbox.d1, batch: async (statements) => (statements.length > 3 ? Promise.reject(new Error('falla simulada')) : inbox.d1.batch(statements)) };
    const worst = await runReconciliation(failing, inbox.config, { now: () => T0 });
    assert.equal(worst.calls, CALL_LIMIT);
    assert.equal(inbox.rows('SELECT count(*) AS n FROM payment_notifications WHERE attempts = 1')[0].n, 15);
    assert.equal(inbox.rows('SELECT count(*) AS n FROM payment_notifications WHERE lease_run IS NOT NULL')[0].n, 0);
  });

  test('Dos corridas a la vez nunca toman lo mismo', async () => {
    const env = setup();
    const orders = Array.from({ length: 6 }, () => addOrder(env));
    const [a, b] = await Promise.all([
      runReconciliation(env.d1, env.config, { now: () => T0, run: 'corrida-a' }),
      runReconciliation(env.d1, env.config, { now: () => T0, run: 'corrida-b' }),
    ]);
    assert.equal(a.orders + b.orders, orders.length);
    for (const order of orders) {
      assert.equal(env.mp.calls.filter((call) => call.includes(`external_reference=${order}`)).length, 1, order);
    }
  });

  test('Una escritura con la reserva vencida y tomada por otra corrida no tiene efecto', async () => {
    const env = setup();
    const order = addOrder(env);
    let stolen = false;
    // Mientras la corrida espera a Mercado Pago, su reserva vence y otra corrida toma el pedido
    const slowFetch = async (input, init) => {
      if (!stolen && String(input).includes('/v1/payments/search')) {
        stolen = true;
        env.db.prepare("UPDATE orders SET lease_run = 'otra-corrida', next_check_at = ? WHERE id = ?").run(iso(T0 + 30 * MIN), order);
      }
      return env.mp.fetch(input, init);
    };
    await runReconciliation(env.d1, { ...env.config, fetch: slowFetch }, { now: () => T0, run: 'demorada' });
    assert.deepEqual(env.rows('SELECT lease_run, next_check_at FROM orders'), [{ lease_run: 'otra-corrida', next_check_at: iso(T0 + 30 * MIN) }]);
  });

  test('Pasada la hora límite no empieza ninguna unidad', async () => {
    const env = setup();
    addOrder(env);
    addOrder(env);
    let now = T0;
    const summary = await runReconciliation(env.d1, { ...env.config, fetch: async (input, init) => { now += 11 * MIN; return env.mp.fetch(input, init); } },
      { now: () => now });
    assert.deepEqual([summary.orders, summary.stopped], [1, 'hora límite']);
    assert.equal(env.rows('SELECT count(*) AS n FROM orders WHERE lease_run IS NOT NULL')[0].n, 0);
  });

  test('Si falla guardar, no queda nada a medias y el pago vuelve a quedar vencido', async () => {
    const env = setup();
    const order = addOrder(env, { next: NEVER });
    env.db.prepare(`INSERT INTO payments (payment_id, order_id, status, amount_cents, currency, valid, mp_updated_at)
      VALUES ('7100', ?, 'in_process', 1000, 'ARS', 1, ?)`).run(order, iso(T0 - HOUR));
    env.mp.addPayment('7100', order, { date_last_updated: iso(T0) });
    env.state.failNextBatch = null;
    // La reserva funciona; el batch que guarda el pago falla
    let batches = 0;
    const d1 = { ...env.d1, batch: async (statements) => { batches += 1; if (batches === 2) throw new Error('corte simulado'); return env.d1.batch(statements); } };
    const summary = await runReconciliation(d1, env.config, { now: () => T0 });
    assert.equal(summary.errors.length, 1);
    assert.deepEqual(env.rows("SELECT status, lease_run, next_check_at FROM payments"), [{ status: 'in_process', lease_run: null, next_check_at: iso(T0) }]);
    assert.equal(env.rows('SELECT count(*) AS n FROM payment_events')[0].n, 0);
    assert.equal(env.rows("SELECT status FROM orders")[0].status, 'pending');
  });

  test('Verifica el cierre de la preferencia, también sin preferencia guardada, sin frenar la búsqueda', async () => {
    const env = setup();
    const old = T0 - 3 * DAY;
    const withPreference = addOrder(env, { created: old, preference: 'pref-1' });
    const withoutPreference = addOrder(env, { created: old });
    const broken = addOrder(env, { created: old, preference: 'pref-rota' });
    const open = addOrder(env, { created: T0 - HOUR, preference: 'pref-abierta' });
    env.mp.preferences.set('pref-1', { id: 'pref-1', expires: true, expiration_date_to: iso(old + DAY), external_reference: withPreference });
    env.mp.preferences.set('pref-2', { id: 'pref-2', expires: true, expiration_date_to: iso(old + DAY), external_reference: withoutPreference });
    const summary = await runReconciliation(env.d1, env.config, { now: () => T0 });
    const closed = Object.fromEntries(env.rows('SELECT id, preference_closed_verified_at AS c, mp_preference_id AS p FROM orders').map((row) => [row.id, row]));
    assert.equal(closed[withPreference].c, iso(T0));
    // Encontrada por búsqueda: se usa para el cierre, pero nunca se guarda en el pedido (el checkout no cambia)
    assert.deepEqual([closed[withoutPreference].c, closed[withoutPreference].p], [iso(T0), null]);
    assert.equal(closed[broken].c, null);
    // Antes del vencimiento no se verifica el cierre
    assert.equal(env.mp.calls.some((call) => call.includes('pref-abierta')), false);
    assert.equal(closed[open].c, null);
    // La preferencia que falla no impide buscar los pagos de su pedido
    assert.equal(env.mp.calls.filter((call) => call.includes(`external_reference=${broken}`) && call.startsWith('/v1/payments/search')).length, 1);
    assert.deepEqual([summary.orders, summary.errors.length], [4, 1]);
  });

  test('La búsqueda avanza página por página y se retoma en la corrida siguiente', async () => {
    const env = setup();
    const order = addOrder(env);
    for (let index = 0; index < 5; index += 1) env.mp.addPayment(String(9100 + index), order, { date_created: iso(T0 - (10 - index) * MIN) });
    // Presupuesto para dos páginas de 2: reserva, 2 páginas y la liberación
    const first = await runReconciliation(env.d1, env.config, { now: () => T0, pageSize: 2, limit: 6 });
    assert.deepEqual([first.pages, first.queued], [2, 4]);
    assert.deepEqual(env.rows('SELECT search_offset, lease_run, next_check_at FROM orders'), [{ search_offset: 4, lease_run: null, next_check_at: iso(T0) }]);
    // Con el presupuesto normal: primero la bandeja (los 4 encolados) y después la página que faltaba
    const second = await runReconciliation(env.d1, env.config, { now: () => T0 + MIN, pageSize: 2 });
    assert.deepEqual([second.entries, second.queued], [4, 1]);
    assert.deepEqual(env.rows('SELECT search_offset, next_check_at FROM orders'), [{ search_offset: 0, next_check_at: iso(T0 + 16 * MIN) }]);
  });
});
