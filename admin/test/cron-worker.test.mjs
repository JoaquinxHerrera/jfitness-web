// El Cron de la reconciliación (MVP, etapa B) en el Worker real del panel: se dispara con
// wrangler dev --test-scheduled, contra Mercado Pago simulado y una base de prueba propia.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHarness } from './harness.mjs';
import { COLLECTOR, startMercadoPago } from './mp-mock.mjs';

const PORT = 48793;
const harness = createHarness({ suite: 'cron', port: PORT, inspectorPort: 48794 });
let mp;
const sql = (command) => harness.wrangler('d1', 'execute', 'jfitness', '--command', command);
const rows = (query) => JSON.parse(harness.wrangler('d1', 'execute', 'jfitness', '--json', '--command', query))[0].results;
const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

// Dispara una corrida y espera a que termine (el Cron trabaja dentro de waitUntil)
async function trigger(done) {
  const response = await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/15+*+*+*+*`);
  assert.equal(response.status, 200);
  await response.text();
  const deadline = Date.now() + 15_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('La corrida no terminó en 15 segundos');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

before(async () => {
  await harness.prepare();
  mp = await startMercadoPago(48799);
}, { timeout: 120_000 });
after(async () => {
  await mp?.close();
  await harness.close();
});

describe('Cron del panel', () => {
  test('Sin credenciales de Mercado Pago no consulta nada', async () => {
    await harness.startServer({}, { args: ['--test-scheduled'] });
    sql(`INSERT INTO orders (id, buyer_email, total_cents, access_token_hash, created_at) VALUES ('${'c'.repeat(32)}', 'a@b.co', 1000, 'hc', '${hourAgo()}')`);
    const response = await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/15+*+*+*+*`);
    assert.equal(response.status, 200);
    await response.text();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(mp.state.requests.length, 0);
    assert.equal(rows(`SELECT next_check_at FROM orders WHERE id = '${'c'.repeat(32)}'`)[0].next_check_at, null);
  }, { timeout: 120_000 });

  test('Reverifica un pago guardado sin agenda y encola los pagos nuevos de un pedido', async () => {
    await harness.startServer({ MP_ACCESS_TOKEN: 'TEST-token-del-cron', MP_COLLECTOR_ID: COLLECTOR, MP_API_BASE: mp.base }, { args: ['--test-scheduled'] });
    const known = 'd'.repeat(32);
    const fresh = 'e'.repeat(32);
    sql(`INSERT INTO orders (id, buyer_email, total_cents, access_token_hash, created_at) VALUES ('${known}', 'a@b.co', 1000, 'hd', '${hourAgo()}'), ('${fresh}', 'b@b.co', 1000, 'he', '${hourAgo()}');
      INSERT INTO payments (payment_id, order_id, status, status_detail, amount_cents, currency, valid, mp_updated_at)
        VALUES ('6201', '${known}', 'in_process', 'pending_contingency', 1000, 'ARS', 1, '2026-01-01T00:00:00.000Z')`);
    // En Mercado Pago el pago en proceso ya se aprobó, y el otro pedido tiene un pago que la tienda no conoce
    mp.addPayment('6201', { order: known, amount: 10 });
    mp.addPayment('6202', { order: fresh, amount: 10 });
    await trigger(() => rows(`SELECT count(*) AS n FROM orders WHERE next_check_at IS NOT NULL AND lease_run IS NULL AND id IN ('${known}', '${fresh}')`)[0].n === 2);
    assert.deepEqual(rows(`SELECT status FROM orders WHERE id = '${known}'`), [{ status: 'paid' }]);
    assert.deepEqual(rows("SELECT source, status FROM payment_events WHERE mp_payment_id = '6201'"), [{ source: 'reverificacion', status: 'approved' }]);
    assert.deepEqual(rows("SELECT id, source, processed_at FROM payment_notifications"), [{ id: 'busqueda:6202', source: 'busqueda', processed_at: null }]);
    // Todas las llamadas fueron a Mercado Pago simulado, con el token configurado
    assert.ok(mp.state.requests.every((request) => request.authorization === 'Bearer TEST-token-del-cron'));
    // La corrida siguiente confirma el pago encolado
    sql("UPDATE payment_notifications SET next_check_at = '2000-01-01T00:00:00.000Z'");
    await trigger(() => rows("SELECT processed_at FROM payment_notifications")[0].processed_at !== null);
    assert.deepEqual(rows(`SELECT status FROM orders WHERE id = '${fresh}'`), [{ status: 'paid' }]);
  }, { timeout: 120_000 });
});
