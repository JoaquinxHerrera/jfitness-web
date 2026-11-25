// El Cron de la reconciliación (MVP, etapa B) en el Worker real del panel: se dispara con
// wrangler dev --test-scheduled, contra Mercado Pago simulado y una base de prueba propia.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { verifyCredential } from '../../src/lib/access.ts';
import { createHarness } from './harness.mjs';
import { COLLECTOR, startMercadoPago } from './mp-mock.mjs';
import { startResend } from './resend-mock.mjs';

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

  // Etapa D2.2: la fase de emails corre después de la reconciliación, en la misma corrida
  test('Con configuración de email: después de reconciliar, crea y manda el email de acceso de los pedidos pagados que no lo tienen', async () => {
    const resend = await startResend();
    const secret = randomBytes(32).toString('base64url');
    try {
      await harness.startServer({
        MP_ACCESS_TOKEN: 'TEST-token-del-cron', MP_COLLECTOR_ID: COLLECTOR, MP_API_BASE: mp.base,
        RESEND_API_KEY: 're_prueba_cron', EMAIL_FROM: 'tienda@example.com', STORE_URL: 'https://tienda.example', ACCESS_TOKEN_SECRET: secret, RESEND_API_BASE: resend.base,
      }, { args: ['--test-scheduled'] });
      const fresh = 'f'.repeat(32);
      const old = '1'.repeat(32);
      sql(`INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, paid_at) VALUES ('${fresh}', 'nuevo@example.com', 'paid', 1000, 'hf', datetime('now')), ('${old}', 'viejo@example.com', 'paid', 1000, 'h1', '2020-01-01 00:00:00');
        INSERT INTO payments (payment_id, order_id, status, status_detail, amount_cents, currency, valid, mp_updated_at, next_check_at)
          VALUES ('6301', '${fresh}', 'approved', 'accredited', 1000, 'ARS', 1, '2026-01-01T00:00:00.000Z', '9999-12-31T00:00:00.000Z'),
                 ('6302', '${old}', 'approved', 'accredited', 1000, 'ARS', 1, '2026-01-01T00:00:00.000Z', '9999-12-31T00:00:00.000Z')`);
      // Los pedidos pagados desde la fecha de corte (incluye los que pagó la prueba anterior), nunca el viejo
      const expected = rows(`SELECT o.id FROM orders o JOIN email_settings s ON s.id = 1 WHERE o.status = 'paid' AND datetime(o.paid_at) >= datetime(s.access_emails_since) ORDER BY o.id`).map((row) => row.id);
      assert.ok(expected.includes(fresh));
      assert.ok(!expected.includes(old));
      const response = await fetch(`http://127.0.0.1:${PORT}/__scheduled?cron=*/15+*+*+*+*`);
      assert.equal(response.status, 200);
      await response.text();
      const deadline = Date.now() + 20_000;
      while (resend.state.delivered.length < expected.length) {
        if (Date.now() > deadline) throw new Error(`La corrida mandó ${resend.state.delivered.length} de ${expected.length} emails en 20 segundos`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(resend.state.delivered.length, expected.length);
      const links = resend.state.requests.map((request) => request.body.text.match(/descargas#(\S+)/)[1]);
      assert.deepEqual(links.map((item) => item.slice(0, 32)).sort(), expected);
      const mine = links.find((item) => item.startsWith(fresh));
      assert.equal(await verifyCredential(secret, mine, 1), true);
      assert.ok(resend.state.requests.every((request) => request.authorization === 'Bearer re_prueba_cron'));
      assert.deepEqual(rows("SELECT order_id, status FROM email_log ORDER BY order_id"), expected.map((id) => ({ order_id: id, status: 'enviado' })));
    } finally {
      await resend.close();
    }
  }, { timeout: 120_000 });
});
