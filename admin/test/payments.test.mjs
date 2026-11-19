// Pruebas de la confirmación de pagos (MVP, etapa A), sin Worker: las sentencias reales de
// src/lib/payments.ts contra SQLite en memoria con las migraciones reales, y la consulta del pago
// contra un fetch simulado. Ninguna sale a internet.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { getAccountId, getPayment } from '../../src/lib/mercadopago.ts';
import { applyPayment, confirmPayment } from '../../src/lib/payments.ts';
import { RETURN_LIMITS, claimReturnCheck, hashIp, normalizeIp } from '../../src/lib/return-checks.ts';
import { createHash } from 'node:crypto';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);
const migrationFiles = readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort();
const CONFIG = { token: 'TEST-1-2-777', api: 'http://127.0.0.1:1', siteUrl: null, collectorId: '777' };

// Como Wrangler: cada migración en su transacción (PRAGMA defer_foreign_keys vale solo dentro de una)
function migrate(db, files) {
  for (const file of files) {
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

// Base como D1: claves foráneas activas y el batch como transacción
function database() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, migrationFiles);
  db.exec("INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
  db.exec("INSERT INTO products (id, slug, name, category_id) VALUES ('guia', 'guia', 'Guía', 'guias'), ('recetas', 'recetas', 'Recetas', 'guias')");
  const d1 = {
    prepare: (query) => ({ bind: (...args) => ({ query, args }) }),
    batch: async (statements) => {
      db.exec('BEGIN');
      try {
        const results = statements.map(({ query, args }) => {
          const statement = db.prepare(query);
          return statement.columns().length ? { results: statement.all(...args) } : { meta: { changes: Number(statement.run(...args).changes) } };
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, d1 };
}

let orderNumber = 0;
function order(db, { email = 'a@b.co', total = 1000, currency = 'ARS', products = ['guia'] } = {}) {
  orderNumber += 1;
  const id = orderNumber.toString(16).padStart(32, '0');
  db.prepare("INSERT INTO orders (id, buyer_email, total_cents, currency, access_token_hash) VALUES (?, ?, ?, ?, ?)").run(id, email, total, currency, `h${id}`);
  products.forEach((product, index) => db.prepare('INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents) VALUES (?, ?, ?, ?, ?)')
    .run(`${id}-${index}`, id, product, product, total));
  return id;
}

let clock = Date.parse('2026-11-15T12:00:00.000Z');
// Un pago como lo devuelve getPayment; cada uno con una actualización más nueva que el anterior
const payment = (ref, fields = {}) => {
  clock += 60_000;
  return {
    id: '1001', status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: '777',
    externalReference: ref, dateApproved: '2026-11-15T12:00:00.000Z', updatedAt: new Date(clock).toISOString(), ...fields,
  };
};
const orderStatus = (db, id) => db.prepare('SELECT status FROM orders WHERE id = ?').get(id).status;
const stored = (db, id = '1001') => db.prepare('SELECT * FROM payments WHERE payment_id = ?').get(id);
const events = (db, id = '1001') => db.prepare('SELECT * FROM payment_events WHERE mp_payment_id = ? ORDER BY rowid').all(id);
// La restitución como la registrará el panel (etapa E): evento con responsable, motivo y evidencia, y puntero en el pago
function restitute(db, paymentId, orderId) {
  const { status_detail: detail } = stored(db, paymentId);
  db.prepare(`INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, source, kind, actor, reason, evidence_ref)
    VALUES ('rest-1', ?, ?, 'charged_back', ?, 'panel', 'restitucion_contracargo', 'admin@jf', 'Contracargo resuelto a favor', 'caso 123 en el panel de MP')`).run(orderId, paymentId, detail);
  db.prepare("UPDATE payments SET chargeback_restitution_event_id = 'rest-1', chargeback_restitution_detail = ? WHERE payment_id = ?").run(detail, paymentId);
}

describe('Migración 0005', () => {
  test('Conserva los pedidos, sus ítems y eventos, y rechaza estados desconocidos', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, migrationFiles.filter((name) => name < '0005'));
    db.exec(`INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías');
      INSERT INTO products (id, slug, name, category_id) VALUES ('guia', 'guia', 'Guía', 'guias')`);
    const statuses = ['pending', 'paid', 'rejected', 'refunded', 'cancelled'];
    statuses.forEach((status, index) => {
      db.prepare(`INSERT INTO orders (id, buyer_email, status, total_cents, mp_preference_id, access_token_hash, email_status, paid_at, mp_checkout_url, checkout_expires_at)
        VALUES (?, 'a@b.co', ?, 1000, ?, ?, 'sent', '2026-11-01 10:00:00', 'https://www.mercadopago.com.ar/x', '2026-11-02 10:00:00')`).run(`p${index}`, status, `pref-${index}`, `h${index}`);
      db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents, download_count) VALUES (?, ?, 'guia', 'Guía', 1000, 3)").run(`i${index}`, `p${index}`);
    });
    db.exec("INSERT INTO payment_events (id, order_id, mp_payment_id, status) VALUES ('e1', 'p1', '55', 'approved')");
    const snapshot = () => JSON.stringify([
      db.prepare(`SELECT id, buyer_email, status, total_cents, currency, mp_preference_id, mp_payment_id, access_token_hash, email_status,
        created_at, paid_at, updated_at, mp_checkout_url, checkout_expires_at FROM orders ORDER BY id`).all(),
      db.prepare('SELECT * FROM order_items ORDER BY id').all(),
      db.prepare('SELECT id, order_id, mp_payment_id, status, received_at FROM payment_events').all(),
    ]);
    const before = snapshot();
    migrate(db, ['0005_payments.sql']);
    assert.equal(snapshot(), before);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare("SELECT DISTINCT access_version, search_offset, email_attempts FROM orders").all().map((row) => ({ ...row })),
      [{ access_version: 1, search_offset: 0, email_attempts: 0 }]);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'orders' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((row) => row.name);
    assert.deepEqual(indexes, ['orders_email', 'orders_next_check', 'orders_pending_expiry', 'orders_status']);
    assert.throws(() => db.exec("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES ('x', 'a@b.co', 'aprobado', 1, 'hx')"), /CHECK/);
    for (const status of ['disputed', 'charged_back']) db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES (?, 'a@b.co', ?, 1, ?)").run(status, status, `h-${status}`);

    // Con un estado que la tabla nueva no admite, la migración se detiene sin dejar nada a medias
    const other = new DatabaseSync(':memory:');
    other.exec('PRAGMA foreign_keys = ON');
    migrate(other, migrationFiles.filter((name) => name < '0005'));
    other.exec("PRAGMA ignore_check_constraints = ON; INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash) VALUES ('raro', 'a@b.co', 'otro', 1, 'h'); PRAGMA ignore_check_constraints = OFF");
    assert.throws(() => migrate(other, ['0005_payments.sql']), /CHECK/);
    assert.equal(other.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('payments', 'orders_copia')").get().n, 0);
    assert.equal(other.prepare("SELECT status FROM orders WHERE id = 'raro'").get().status, 'otro');
  });

  test('El historial de pagos solo admite agregar, y una restitución exige responsable, motivo y evidencia', () => {
    const { db } = database();
    const id = order(db);
    db.prepare("INSERT INTO payment_events (id, order_id, mp_payment_id, status, source, kind) VALUES ('e1', ?, '1', 'approved', 'retorno', 'pago')").run(id);
    assert.throws(() => db.exec("UPDATE payment_events SET status = 'refunded'"), /solo agregado/);
    assert.throws(() => db.exec('DELETE FROM payment_events'), /solo agregado/);
    assert.throws(() => db.exec("INSERT INTO payment_events (id, order_id, mp_payment_id) VALUES ('e2', '', '1')"), /pedido vacio/);
    const restitution = (fields) => db.prepare(`INSERT INTO payment_events (id, order_id, mp_payment_id, source, kind, actor, reason, evidence_ref)
      VALUES (?, ?, '1', 'panel', 'restitucion_contracargo', ?, ?, ?)`).run(fields.id, id, fields.actor, fields.reason, fields.evidence);
    for (const [name, fields] of [['sin responsable', { actor: null }], ['motivo corto', { reason: 'corto' }], ['sin evidencia', { evidence: '  ' }]]) {
      assert.throws(() => restitution({ id: name, actor: 'admin', reason: 'Resuelto a favor de la tienda', evidence: 'caso 1', ...fields }), /restitucion/, name);
    }
    restitution({ id: 'ok', actor: 'admin', reason: 'Resuelto a favor de la tienda', evidence: 'caso 1' });
  });
});

describe('Estado del pedido', () => {
  test('Sigue a los pagos válidos: pendiente, pagado, en disputa sin acceso, contracargo y devolución', async () => {
    const { db, d1 } = database();
    const id = order(db);
    const steps = [
      [{ status: 'pending', statusDetail: 'pending_contingency', dateApproved: null }, 'pending'],
      [{ status: 'approved' }, 'paid'],
      [{ status: 'in_mediation', statusDetail: null }, 'disputed'],
      [{ status: 'approved' }, 'paid'],
      [{ status: 'charged_back', statusDetail: 'settled' }, 'charged_back'],
      [{ status: 'charged_back', statusDetail: 'reimbursed' }, 'charged_back'],
      [{ status: 'approved' }, 'paid'],
      [{ status: 'refunded', statusDetail: 'refunded', refundedCents: 1000 }, 'refunded'],
    ];
    // Motivo de revisión esperado después de cada paso: una disputa y un contracargo marcan el pago
    const reasons = [null, null, 'disputa', 'disputa', 'contracargo', 'contracargo con resolución por confirmar',
      'contracargo con resolución por confirmar', 'contracargo con resolución por confirmar'];
    for (const [index, [fields, expected]] of steps.entries()) {
      const result = await applyPayment(d1, CONFIG, payment(id, fields), 'retorno');
      assert.equal(result.orderStatus, expected, JSON.stringify(fields));
      assert.equal(orderStatus(db, id), expected, JSON.stringify(fields));
      const row = stored(db);
      assert.deepEqual([row.needs_review, row.review_reason], [reasons[index] ? 1 : 0, reasons[index]], JSON.stringify(fields));
    }
    // Un evento por cambio, con su origen; el primer pago fija paid_at
    assert.deepEqual(events(db).map((event) => event.status), steps.map(([fields]) => fields.status));
    assert.ok(events(db).every((event) => event.source === 'retorno' && event.kind === 'pago' && event.order_id === id));
    assert.ok(db.prepare('SELECT paid_at FROM orders WHERE id = ?').get(id).paid_at);
  });

  test('Un pago no válido se guarda con revisión y no da acceso', async () => {
    const { db, d1 } = database();
    const cases = [
      [{ collectorId: '999' }, CONFIG, 'cuenta'],
      [{ amountCents: 1 }, CONFIG, 'importe'],
      [{ currency: 'USD' }, CONFIG, 'moneda'],
      [{ collectorId: null, amountCents: 5, currency: 'BRL' }, CONFIG, 'cuenta, importe, moneda'],
      // La cuenta del pago es la del número final del token, pero no la configurada: no vale
      [{ collectorId: '4567' }, { ...CONFIG, token: 'APP_USR-1-2-3-4567' }, 'cuenta'],
    ];
    for (const [index, [fields, config, error]] of cases.entries()) {
      const id = order(db);
      const paymentId = `20${index}`;
      const result = await applyPayment(d1, config, payment(id, { id: paymentId, ...fields }), 'retorno');
      assert.equal(result.valid, false, error);
      assert.equal(orderStatus(db, id), 'pending', error);
      const row = stored(db, paymentId);
      assert.deepEqual([row.valid, row.validation_error, row.needs_review, row.review_reason], [0, error, 1, `pago no válido: ${error}`]);
    }
  });

  test('La marca de revisión no cambia el acceso', async () => {
    const { db, d1 } = database();
    const id = order(db);
    await applyPayment(d1, CONFIG, payment(id, { refundedCents: 300 }), 'retorno');
    assert.deepEqual([stored(db).needs_review, stored(db).review_reason, orderStatus(db, id)], [1, 'devolución parcial', 'paid']);
    // Un pago aprobado sin marca, marcado después a mano: el recálculo del pedido no la consulta
    // Otro email, así no cuenta como compra repetida del pedido anterior
    const clean = order(db, { email: 'otro@b.co' });
    await applyPayment(d1, CONFIG, payment(clean, { id: '1002' }), 'retorno');
    assert.equal(stored(db, '1002').needs_review, 0);
    db.prepare("UPDATE payments SET needs_review = 1, review_reason = 'marcado a mano' WHERE payment_id = '1002'").run();
    // El pedido se pone en pendiente para que el recálculo tenga que decidir de nuevo
    db.prepare("UPDATE orders SET status = 'pending' WHERE id = ?").run(clean);
    await applyPayment(d1, CONFIG, payment(clean, { id: '1002' }), 'retorno');
    assert.deepEqual([stored(db, '1002').needs_review, stored(db, '1002').review_reason, orderStatus(db, clean)], [1, 'marcado a mano', 'paid']);
  });

  test('Contracargo con restitución: acceso mientras no cambie el detalle', async () => {
    const { db, d1 } = database();
    const id = order(db);
    await applyPayment(d1, CONFIG, payment(id, { status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    assert.equal(orderStatus(db, id), 'charged_back');
    restitute(db, '1001', id);
    // Una nueva consulta con el mismo estado y detalle recalcula: la restitución aplica
    await applyPayment(d1, CONFIG, payment(id, { status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    assert.equal(orderStatus(db, id), 'paid');
    // Cualquier cambio de detalle la quita: sin acceso y a revisión
    await applyPayment(d1, CONFIG, payment(id, { status: 'charged_back', statusDetail: 'reimbursed' }), 'retorno');
    assert.equal(orderStatus(db, id), 'charged_back');
    const row = stored(db);
    assert.deepEqual([row.chargeback_restitution_event_id, row.chargeback_restitution_detail, row.needs_review, row.review_reason],
      [null, null, 1, 'contracargo con resolución por confirmar']);
    // El historial conserva la restitución
    assert.ok(events(db).some((event) => event.kind === 'restitucion_contracargo'));
    // Volver al detalle anterior no la reactiva
    await applyPayment(d1, CONFIG, payment(id, { status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    assert.equal(orderStatus(db, id), 'charged_back');
  });

  test('Otro pago vigente conserva el acceso aunque uno esté en disputa; el segundo cobro queda a revisión', async () => {
    const { db, d1 } = database();
    const id = order(db);
    await applyPayment(d1, CONFIG, payment(id, { id: '1' }), 'retorno');
    await applyPayment(d1, CONFIG, payment(id, { id: '2' }), 'retorno');
    assert.deepEqual([stored(db, '1').needs_review, stored(db, '2').review_reason], [0, 'cobro duplicado']);
    await applyPayment(d1, CONFIG, payment(id, { id: '1', status: 'in_mediation', statusDetail: null }), 'retorno');
    assert.equal(orderStatus(db, id), 'paid');
    await applyPayment(d1, CONFIG, payment(id, { id: '2', status: 'refunded', refundedCents: 1000 }), 'retorno');
    assert.equal(orderStatus(db, id), 'disputed');
  });

  test('Un pago aprobado conserva el acceso aunque otro tenga un contracargo; sin el aprobado, no hay acceso', async () => {
    const { db, d1 } = database();
    const id = order(db);
    await applyPayment(d1, CONFIG, payment(id, { id: '1' }), 'retorno');
    await applyPayment(d1, CONFIG, payment(id, { id: '2', status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    assert.equal(orderStatus(db, id), 'paid');
    // Un pago válido pero pendiente no da acceso
    await applyPayment(d1, CONFIG, payment(id, { id: '3', status: 'pending', statusDetail: 'pending_contingency', dateApproved: null }), 'retorno');
    await applyPayment(d1, CONFIG, payment(id, { id: '1', status: 'refunded', refundedCents: 1000 }), 'retorno');
    assert.equal(orderStatus(db, id), 'charged_back');
  });

  test('La restitución solo vale con un evento de restitución del mismo pago, pedido y detalle', async () => {
    const { db, d1 } = database();
    const id = order(db);
    const otherOrder = order(db);
    await applyPayment(d1, CONFIG, payment(id, { id: '1', status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    await applyPayment(d1, CONFIG, payment(otherOrder, { id: '2', status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    await applyPayment(d1, CONFIG, payment(id, { id: '3', status: 'approved', amountCents: 5 }), 'retorno');
    const event = (eventId, fields) => {
      const values = { order: id, payment: '1', status: 'charged_back', detail: 'settled', kind: 'restitucion_contracargo', ...fields };
      db.prepare(`INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, source, kind, actor, reason, evidence_ref)
        VALUES (?, ?, ?, ?, ?, 'panel', ?, ?, ?, ?)`).run(eventId, values.order, values.payment, values.status, values.detail, values.kind,
        values.kind === 'restitucion_contracargo' ? 'admin' : null, values.kind === 'restitucion_contracargo' ? 'Resuelto a favor de la tienda' : null,
        values.kind === 'restitucion_contracargo' ? 'caso 1' : null);
    };
    // Cada caso de rechazo cumple todas las condiciones menos una: un pago no válido (cuenta ajena) que sí
    // está en contracargo, y uno válido con el mismo detalle que no está en contracargo
    await applyPayment(d1, CONFIG, payment(id, { id: '4', status: 'charged_back', statusDetail: 'settled', collectorId: '999' }), 'retorno');
    // El aprobado va en un pedido propio, para no dar acceso al pedido que se revisa abajo
    const approvedOrder = order(db);
    await applyPayment(d1, CONFIG, payment(approvedOrder, { id: '5', status: 'approved', statusDetail: 'settled' }), 'retorno');
    assert.deepEqual([stored(db, '4').valid, stored(db, '4').status, stored(db, '5').valid, stored(db, '5').status], [0, 'charged_back', 1, 'approved']);
    event('pago', { kind: 'pago' });
    event('otro-pago', { payment: '2', order: otherOrder });
    event('otro-detalle', { detail: 'reimbursed' });
    event('otro-estado', { status: 'approved' });
    event('ok', {});
    event('ok-4', { payment: '4' });
    event('ok-5', { payment: '5', order: approvedOrder });
    const point = (paymentId, eventId, detail = 'settled') =>
      db.prepare('UPDATE payments SET chargeback_restitution_event_id = ?, chargeback_restitution_detail = ? WHERE payment_id = ?').run(eventId, detail, paymentId);
    for (const [name, paymentId, eventId, detail] of [
      ['evento que no es de restitución', '1', 'pago'],
      ['restitución de otro pago', '1', 'otro-pago'],
      ['restitución de otro detalle', '1', 'otro-detalle'],
      ['restitución registrada sin contracargo', '1', 'otro-estado'],
      ['detalle distinto del pago', '1', 'ok', 'reimbursed'],
      ['pago no válido', '4', 'ok-4'],
      ['pago que no está en contracargo', '5', 'ok-5'],
    ]) {
      assert.throws(() => point(paymentId, eventId, detail), /restitucion no valida/, name);
    }
    // Lo mismo al insertar el pago con el puntero ya puesto (disparador de INSERT), en un pedido aparte
    const inserted = order(db);
    event('ins-ok', { payment: '6', order: inserted });
    const insert = (eventId, { valid = 1, status = 'charged_back', detail = 'settled' } = {}) => db.prepare(`INSERT INTO payments
      (payment_id, order_id, status, status_detail, amount_cents, currency, valid, validation_error, mp_updated_at, chargeback_restitution_event_id, chargeback_restitution_detail)
      VALUES ('6', ?, ?, ?, 1000, 'ARS', ?, ?, '2026-11-15T12:00:00.000Z', ?, 'settled')`).run(inserted, status, detail, valid, valid ? null : 'cuenta', eventId);
    for (const [name, eventId, fields] of [
      ['al insertar: evento de otro pago y pedido', 'ok', {}],
      ['al insertar: pago no válido', 'ins-ok', { valid: 0 }],
      ['al insertar: pago que no está en contracargo', 'ins-ok', { status: 'approved' }],
      ['al insertar: detalle distinto del pago', 'ins-ok', { detail: 'reimbursed' }],
    ]) {
      assert.throws(() => insert(eventId, fields), /restitucion no valida/, name);
    }
    assert.equal(stored(db, '6'), undefined);
    insert('ins-ok');
    assert.equal(stored(db, '6').chargeback_restitution_event_id, 'ins-ok');
    assert.equal(orderStatus(db, id), 'charged_back');
    point('1', 'ok');
    // El pago aprobado por otro importe sigue sin contar; la restitución válida sí, al recalcular
    await applyPayment(d1, CONFIG, payment(id, { id: '1', status: 'charged_back', statusDetail: 'settled' }), 'retorno');
    assert.equal(orderStatus(db, id), 'paid');
  });

  test('Compra repetida: los dos pedidos tienen acceso y el segundo pago queda a revisión', async () => {
    const { db, d1 } = database();
    const first = order(db, { products: ['guia'] });
    const second = order(db, { products: ['guia', 'recetas'] });
    await applyPayment(d1, CONFIG, payment(first, { id: '1' }), 'retorno');
    await applyPayment(d1, CONFIG, payment(second, { id: '2' }), 'retorno');
    assert.deepEqual([orderStatus(db, first), orderStatus(db, second)], ['paid', 'paid']);
    assert.deepEqual([stored(db, '1').needs_review, stored(db, '2').review_reason], [0, 'posible compra repetida']);
  });
});

describe('Registro de pagos', () => {
  test('Una consulta más vieja no pisa una más nueva y repetir una consulta no agrega eventos', async () => {
    const { db, d1 } = database();
    const id = order(db);
    const old = payment(id, { status: 'pending', statusDetail: 'pending_contingency', dateApproved: null });
    const current = payment(id);
    await applyPayment(d1, CONFIG, current, 'retorno');
    await applyPayment(d1, CONFIG, old, 'retorno');
    await applyPayment(d1, CONFIG, current, 'retorno');
    assert.equal(stored(db).status, 'approved');
    assert.equal(orderStatus(db, id), 'paid');
    assert.equal(events(db).length, 1);
  });

  test('Un pago sin pedido no se importa: deja una fila mínima con pedido NULL', async () => {
    const { db, d1 } = database();
    for (const ref of ['f'.repeat(32), null]) {
      const result = await applyPayment(d1, CONFIG, payment(ref, { id: '3003' }), 'retorno');
      assert.equal(result.kind, 'sin_pedido');
    }
    await applyPayment(d1, CONFIG, payment(null, { id: '3003' }), 'retorno');
    assert.equal(db.prepare('SELECT count(*) AS n FROM payments').get().n, 0);
    const rows = events(db, '3003');
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].order_id, rows[0].kind, rows[0].amount_cents, rows[0].external_reference], [null, 'sin_pedido', 1000, 'f'.repeat(32)]);
  });

  test('Todo o nada: si falla el recálculo del pedido no queda ni el pago ni el evento', async () => {
    const { db, d1 } = database();
    const id = order(db);
    db.exec("CREATE TRIGGER falla_pedido BEFORE UPDATE ON orders BEGIN SELECT RAISE(ABORT, 'falla de prueba'); END");
    await assert.rejects(applyPayment(d1, CONFIG, payment(id), 'retorno'), /falla de prueba/);
    assert.equal(stored(db), undefined);
    assert.deepEqual(events(db), []);
    assert.equal(orderStatus(db, id), 'pending');
  });
});

describe('Consulta del pago a Mercado Pago', () => {
  test('Usa solo los datos del pago, nunca los del pagador; 404 es "no existe" y una respuesta incompleta es un error', async () => {
    const calls = [];
    const original = globalThis.fetch;
    let reply;
    globalThis.fetch = async (url, init) => { calls.push({ url, method: init.method, authorization: init.headers.authorization }); return reply(); };
    try {
      reply = () => Response.json({
        id: 1001, status: 'approved', status_detail: 'accredited', transaction_amount: 125.5, transaction_amount_refunded: 0, currency_id: 'ARS',
        collector_id: 777, external_reference: 'ref', date_approved: '2026-11-15T09:00:00.000-03:00', date_last_updated: '2026-11-15T09:00:01.000-03:00',
        payer: { email: 'comprador@example.com', identification: { number: '123' } },
      });
      const found = await getPayment(CONFIG, '1001');
      assert.deepEqual(found, {
        id: '1001', status: 'approved', statusDetail: 'accredited', amountCents: 12550, refundedCents: 0, currency: 'ARS', collectorId: '777',
        externalReference: 'ref', dateCreated: null, dateApproved: '2026-11-15T12:00:00.000Z', updatedAt: '2026-11-15T12:00:01.000Z',
      });
      assert.deepEqual(calls[0], { url: 'http://127.0.0.1:1/v1/payments/1001', method: 'GET', authorization: 'Bearer TEST-1-2-777' });
      // Un número que no es de pago no llega a la API
      for (const id of ['', 'abc', '1/../../users/me', '1?x=1', '1'.repeat(21)]) assert.equal(await getPayment(CONFIG, id), null, id);
      assert.equal(calls.length, 1);
      reply = () => Response.json({ message: 'not found' }, { status: 404 });
      assert.deepEqual(await confirmPayment(null, CONFIG, '1001', 'retorno'), { kind: 'no_existe' });
      for (const body of [{ id: 1001 }, { id: 2002, status: 'approved', transaction_amount: 1, currency_id: 'ARS', date_last_updated: '2026-11-15T09:00:01.000-03:00' }]) {
        reply = () => Response.json(body);
        await assert.rejects(getPayment(CONFIG, '1001'), /incompleta/);
      }
      reply = () => Response.json({}, { status: 500 });
      await assert.rejects(getPayment(CONFIG, '1001'), /respondió 500/);
    } finally {
      globalThis.fetch = original;
    }
  });

  test('La verificación de la cuenta usa /users/me y no acepta respuestas sin número', async () => {
    const original = globalThis.fetch;
    const calls = [];
    let reply;
    globalThis.fetch = async (url, init) => { calls.push({ url, method: init.method }); return reply(); };
    try {
      reply = () => Response.json({ id: 777, nickname: 'TIENDA', email: 'tienda@example.com' });
      assert.equal(await getAccountId(CONFIG), '777');
      assert.deepEqual(calls, [{ url: 'http://127.0.0.1:1/users/me', method: 'GET' }]);
      for (const body of [{}, { id: 'abc' }, { id: null }]) {
        reply = () => Response.json(body);
        await assert.rejects(getAccountId(CONFIG), /sin número de cuenta/);
      }
      reply = () => Response.json({}, { status: 401 });
      await assert.rejects(getAccountId(CONFIG), /respondió 401/);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('Límite del retorno', () => {
  const LIMITS = { orderSeconds: 10, perIpPerMinute: 3, globalPerMinute: 5, keepHours: 24 };
  const T0 = Date.parse('2026-11-15T12:00:00.000Z');

  test('Una consulta por pedido cada 10 segundos, y límites por IP y global por minuto', async () => {
    const { db, d1 } = database();
    const orders = Array.from({ length: 8 }, () => order(db));
    const claim = (orderId, ip, seconds) => claimReturnCheck(d1, orderId, ip, T0 + seconds * 1000, LIMITS);
    // Pedido inexistente: nunca
    assert.equal(await claim('f'.repeat(32), 'ip-a', 0), false);
    // Mismo pedido: una vez cada 10 segundos
    assert.equal(await claim(orders[0], 'ip-a', 0), true);
    assert.equal(await claim(orders[0], 'ip-b', 9), false);
    assert.equal(await claim(orders[0], 'ip-b', 11), true);
    // Por IP: 3 por minuto, aunque sean pedidos distintos (ip-a ya usó 1)
    assert.equal(await claim(orders[1], 'ip-a', 12), true);
    assert.equal(await claim(orders[2], 'ip-a', 13), true);
    assert.equal(await claim(orders[3], 'ip-a', 14), false);
    // Global: 5 por minuto entre todas las IP (ya van 4)
    assert.equal(await claim(orders[4], 'ip-c', 15), true);
    assert.equal(await claim(orders[5], 'ip-d', 16), false);
    // Pasado el minuto vuelve a haber lugar
    assert.equal(await claim(orders[5], 'ip-d', 75), true);
    // Las filas de más de 24 horas se borran con la siguiente reserva
    assert.equal(await claim(orders[6], 'ip-e', 24 * 3600 + 100), true);
    assert.deepEqual(db.prepare('SELECT order_id FROM return_checks').all().map((row) => row.order_id), [orders[6]]);

    // Los valores reales, los documentados en el MVP (sección 6), y su efecto sin pasar límites
    assert.deepEqual({ ...RETURN_LIMITS }, { orderSeconds: 10, perIpPerMinute: 10, globalPerMinute: 60, keepHours: 24 });
    const real = database();
    const many = Array.from({ length: 61 }, () => order(real.db));
    const claimReal = (orderId, ip, seconds) => claimReturnCheck(real.d1, orderId, ip, T0 + seconds * 1000);
    // Por IP: 10 por minuto, la undécima no (todas dentro del mismo segundo)
    for (let index = 0; index < 10; index += 1) assert.equal(await claimReal(many[index], 'ip-real', 0), true, `IP ${index + 1}`);
    assert.equal(await claimReal(many[10], 'ip-real', 0), false, 'IP 11');
    // Global: 60 por minuto entre todas las IP (ya van 10), la 61.ª no
    for (let index = 10; index < 60; index += 1) assert.equal(await claimReal(many[index], `ip-${index}`, 1), true, `global ${index + 1}`);
    assert.equal(await claimReal(many[60], 'ip-otra', 1), false, 'global 61');
  });

  test('La IP se guarda como HMAC con una clave derivada del token, nunca en claro ni como hash sin clave', async () => {
    const token = 'TEST-token-de-prueba';
    const hash = await hashIp('203.0.113.7', token);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(await hashIp(' 203.0.113.7 ', token), hash);
    assert.notEqual(await hashIp('203.0.113.8', token), hash);
    // Sin el token no se puede reproducir: otro token da otro valor, y no es un SHA-256 de la IP
    assert.notEqual(await hashIp('203.0.113.7', 'otro-token'), hash);
    for (const plain of ['203.0.113.7', 'jf-retorno:203.0.113.7', 'jf-retorno-ip:v1203.0.113.7']) {
      assert.notEqual(createHash('sha256').update(plain).digest('hex'), hash, plain);
    }
    // Una IPv4 escrita como IPv6 cuenta como la misma IPv4
    assert.equal(await hashIp('::ffff:203.0.113.7', token), hash);
  });

  test('Las IPv6 se agrupan por su prefijo /64', async () => {
    const token = 'TEST-token-de-prueba';
    for (const [ip, prefix] of [
      ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
      ['2001:0DB8:0001:0002::1', '2001:db8:1:2::/64'],
      ['2001:db8::1', '2001:db8:0:0::/64'],
      ['::1', '0:0:0:0::/64'],
      ['64:ff9b::192.0.2.33', '64:ff9b:0:0::/64'],
      ['203.0.113.7', '203.0.113.7'],
      ['::ffff:203.0.113.7', '203.0.113.7'],
      ['desconocida', 'desconocida'],
      ['1:2:3', '1:2:3'],
    ]) {
      assert.equal(normalizeIp(ip), prefix, ip);
    }
    // Dos direcciones del mismo /64 comparten el límite; otro /64, no
    const same = await hashIp('2001:db8:1:2::1', token);
    assert.equal(await hashIp('2001:db8:1:2:ffff:ffff:ffff:ffff', token), same);
    assert.notEqual(await hashIp('2001:db8:1:3::1', token), same);
  });
});
