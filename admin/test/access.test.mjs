// Pruebas de la etapa C sin Worker: comparación de tiempo constante, credenciales, cookie, revocación,
// límite del canje, hash de la IP, migración 0006 y quién puede descargar según los estados reales
// que produce la confirmación de pagos. SQLite en memoria con las migraciones reales; secreto sintético.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  accessIpHash, ACCESS_LIMITS, addCredential, claimAccessAttempt, clientIp, constantTimeEqual, COOKIE_NAME, MAX_CREDENTIALS,
  readCookie, rememberOrder, revokeAccess, signCredential, validCredentials, validSecret, verifyCredential, writeCookie,
} from '../../src/lib/access.ts';
import { listDownloads, openDownload } from '../../src/lib/downloads.ts';
import { applyPayment } from '../../src/lib/payments.ts';
import { hashIp } from '../../src/lib/return-checks.ts';
import { memoryD1 } from './d1-memory.mjs';

const SECRET = randomBytes(32).toString('base64url');
const OTHER = randomBytes(32).toString('base64url');
const T0 = Date.parse('2026-11-20T12:00:00.000Z');
const CONFIG = { token: 'TEST-x', api: 'http://127.0.0.1:1', siteUrl: null, collectorId: '777' };
let counter = 0;

function addOrder(store, { status = 'pending', version = 1, product = 'guia', blocked = 0 } = {}) {
  counter += 1;
  const id = counter.toString(16).padStart(32, 'b');
  store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, access_version) VALUES (?, 'a@b.co', ?, 1000, ?, ?)")
    .run(id, status, `h${id}`, version);
  store.db.prepare('INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents, blocked) VALUES (?, ?, ?, ?, 1000, ?)')
    .run(`i${id}`, id, product, 'Guía', blocked);
  return id;
}
const currentFile = (store, product = 'guia', key = 'products/actual.pdf', version = 1) => {
  store.db.prepare('UPDATE product_files SET is_current = 0 WHERE product_id = ?').run(product);
  store.db.prepare('INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES (?, ?, ?, ?, ?, 4, 1)')
    .run(`f-${product}-${version}`, product, version, key, `Guía v${version}.pdf`);
};
// Depósito en memoria, como KV con { type: 'stream' }: el contenido de la clave pedida por partes, o null
const bucket = (objects) => ({ get: async (key, options) => (options?.type === 'stream' && key in objects ? new Blob([objects[key]]).stream() : null) });
const payment = (order, fields = {}) => {
  counter += 1;
  return {
    id: String(9000 + counter), status: 'approved', statusDetail: 'accredited', amountCents: 1000, refundedCents: 0, currency: 'ARS', collectorId: '777',
    externalReference: order, dateCreated: null, dateApproved: '2026-11-15T12:00:00.000Z', updatedAt: new Date(T0 + counter * 60_000).toISOString(), ...fields,
  };
};

describe('Credenciales', () => {
  test('Comparación de tiempo constante: iguales sí; un byte distinto en cualquier posición o largos distintos, no', () => {
    const a = new Uint8Array(32).fill(7);
    assert.equal(constantTimeEqual(a, Uint8Array.from(a)), true);
    for (const position of [0, 15, 31]) {
      const b = Uint8Array.from(a);
      b[position] ^= 1;
      assert.equal(constantTimeEqual(a, b), false, `posición ${position}`);
    }
    assert.equal(constantTimeEqual(a, new Uint8Array(31).fill(7)), false);
    assert.equal(constantTimeEqual(a, new Uint8Array(33).fill(7)), false);
    assert.equal(constantTimeEqual(new Uint8Array(0), new Uint8Array(0)), false);
  });

  test('La firma es el HMAC del pedido y su versión; cualquier alteración o forma distinta no vale', async () => {
    const order = 'c'.repeat(32);
    const credential = await signCredential(SECRET, order, 1);
    const expected = createHmac('sha256', SECRET).update(`jf-acceso:v1:${order}:1`).digest('base64url');
    assert.equal(credential, `${order}.${expected}`);
    assert.match(credential, /^[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(await verifyCredential(SECRET, credential, 1), true);
    const [, sig] = credential.split('.');
    const flip = (index) => `${order}.${sig.slice(0, index)}${sig[index] === 'A' ? 'B' : 'A'}${sig.slice(index + 1)}`;
    const cases = {
      'otro pedido': `${'d'.repeat(32)}.${sig}`,
      'otra versión': await signCredential(SECRET, order, 2),
      'otro secreto': await signCredential(OTHER, order, 1),
      'otro prefijo': `${order}.${createHmac('sha256', SECRET).update(`jf-acceso:v2:${order}:1`).digest('base64url')}`,
      'alterada al inicio': flip(0),
      'alterada al medio': flip(21),
      'alterada al final': flip(41),
      recortada: `${order}.${sig.slice(0, 42)}`,
      alargada: `${order}.${sig}A`,
      'fuera de base64url': `${order}.${sig.slice(0, 42)}+`,
      'base64 con relleno': `${order}.${sig.slice(0, 42)}=`,
      'pedido en mayúsculas': `${order.toUpperCase()}.${sig}`,
      'sin punto': `${order}${sig}`,
      'dos puntos': `${order}.${sig}.x`,
      vacía: '',
    };
    for (const [name, value] of Object.entries(cases)) assert.equal(await verifyCredential(SECRET, value, 1), false, name);
    // Relleno no canónico en el último carácter: decodifica a los mismos bytes, pero no se acepta
    const last = sig.at(-1);
    const sibling = 'AEIMQUYcgkosw048'.includes(last) ? String.fromCharCode(last.charCodeAt(0) + 1) : last;
    if (sibling !== last) assert.equal(await verifyCredential(SECRET, `${order}.${sig.slice(0, 42)}${sibling}`, 1), false, 'relleno no canónico');
    // La de la versión 2 sí vale con la versión 2
    assert.equal(await verifyCredential(SECRET, cases['otra versión'], 2), true);
    // Secreto de menos de 32 bytes: nada vale ni se firma
    assert.equal(validSecret('x'.repeat(31)), false);
    assert.equal(await verifyCredential('x'.repeat(31), credential, 1), false);
    await assert.rejects(signCredential('x'.repeat(31), order, 1));
  });
});

describe('Cookie de compras', () => {
  const jar = () => {
    const calls = [];
    return { calls, set: (name, value, options) => calls.push({ op: 'set', name, value, options }), delete: (name, options) => calls.push({ op: 'delete', name, options }), get: () => undefined };
  };

  test('Solo quedan las credenciales válidas de la versión actual; las alteradas o de pedidos inexistentes salen', async () => {
    const store = memoryD1();
    const a = addOrder(store);
    const b = addOrder(store, { version: 3 });
    const good = await signCredential(SECRET, a, 1);
    const old = await signCredential(SECRET, b, 2);
    const current = await signCredential(SECRET, b, 3);
    const ghost = await signCredential(SECRET, 'e'.repeat(32), 1);
    const raw = [good, old, 'basura', current, ghost, good, `${a}.${'A'.repeat(43)}`].join(',');
    const entries = readCookie(raw);
    assert.deepEqual(entries, [good, old, current, ghost, `${a}.${'A'.repeat(43)}`]);
    assert.deepEqual(await validCredentials(store.d1, SECRET, entries), [good, current]);
    // Una cookie demasiado larga se ignora entera
    assert.deepEqual(readCookie(`${good},`.repeat(20)), []);
  });

  test('Llena: la nueva entra al final, sale la más vieja y la nueva nunca se descarta', () => {
    const list = Array.from({ length: MAX_CREDENTIALS }, (_, index) => `${index.toString(16).padStart(32, 'a')}.${'A'.repeat(43)}`);
    const fresh = `${'f'.repeat(32)}.${'B'.repeat(43)}`;
    const added = addCredential(list, fresh);
    assert.equal(added.length, MAX_CREDENTIALS);
    assert.equal(added.at(-1), fresh);
    assert.equal(added.includes(list[0]), false);
    // Del mismo pedido: reemplaza a la anterior sin desalojar a otra
    const replaced = addCredential(list, `${list[3].slice(0, 32)}.${'C'.repeat(43)}`);
    assert.deepEqual(replaced.slice(0, -1), [...list.slice(0, 3), ...list.slice(4)]);
  });

  test('Atributos: __Host-, Secure, HttpOnly, Path=/, SameSite=Lax, sin Domain, 180 días; vacía se borra', () => {
    const cookies = jar();
    writeCookie(cookies, ['x']);
    writeCookie(cookies, []);
    assert.equal(COOKIE_NAME, '__Host-jf_compras');
    const [set, removed] = cookies.calls;
    assert.equal(set.name, COOKIE_NAME);
    assert.equal(set.value, 'x');
    assert.deepEqual({ ...set.options, encode: undefined }, { path: '/', secure: true, httpOnly: true, sameSite: 'lax', maxAge: 180 * 86_400, encode: undefined });
    assert.equal('domain' in set.options, false);
    assert.equal(removed.op, 'delete');
  });

  test('Revocar invalida la credencial anterior; la nueva vale; "Ir a pagar" guarda la de la versión actual', async () => {
    const store = memoryD1();
    const order = addOrder(store);
    const before = await signCredential(SECRET, order, 1);
    await revokeAccess(store.d1, order);
    assert.deepEqual(await validCredentials(store.d1, SECRET, [before]), []);
    const cookies = jar();
    assert.equal(await rememberOrder(store.d1, SECRET, cookies, order), true);
    assert.equal(cookies.calls[0].value, await signCredential(SECRET, order, 2));
    // Sin secreto válido o con un pedido inexistente, no hace nada
    assert.equal(await rememberOrder(store.d1, 'corto', jar(), order), false);
    assert.equal(await rememberOrder(store.d1, SECRET, jar(), 'e'.repeat(32)), false);
  });
});

describe('Límite del canje', () => {
  test('20 intentos por IP cada 10 minutos, válidos o no; otra IP no se ve afectada; se borra a las 24 horas', async () => {
    const store = memoryD1();
    const ip = await accessIpHash('203.0.113.9', SECRET);
    const other = await accessIpHash('203.0.113.10', SECRET);
    const results = await Promise.all(Array.from({ length: 25 }, () => claimAccessAttempt(store.d1, ip, T0)));
    assert.equal(results.filter(Boolean).length, ACCESS_LIMITS.perIp);
    assert.equal(await claimAccessAttempt(store.d1, other, T0), true);
    // Pasada la ventana hay lugar de nuevo
    assert.equal(await claimAccessAttempt(store.d1, ip, T0 + 10 * 60_000 + 1000), true);
    // Al día siguiente, la siguiente reserva borra lo viejo
    assert.equal(await claimAccessAttempt(store.d1, ip, T0 + 25 * 3_600_000), true);
    assert.deepEqual(store.rows('SELECT count(*) AS n FROM access_attempts')[0], { n: 1 });
  });

  test('El hash de la IP usa su propia clave derivada: distinto del retorno y de cualquier firma; IPv6 por /64', async () => {
    const hash = await accessIpHash('203.0.113.9', SECRET);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.notEqual(hash, await hashIp('203.0.113.9', SECRET));
    assert.notEqual(hash, await accessIpHash('203.0.113.9', OTHER));
    const signature = Buffer.from((await signCredential(SECRET, 'c'.repeat(32), 1)).split('.')[1], 'base64url').toString('hex');
    assert.notEqual(hash, signature);
    assert.equal(await accessIpHash('2001:db8:1:2::1', SECRET), await accessIpHash('2001:db8:1:2:ffff::9', SECRET));
    assert.notEqual(await accessIpHash('2001:db8:1:2::1', SECRET), await accessIpHash('2001:db8:1:3::1', SECRET));
  });

  test('La IP sale solo de CF-Connecting-IP; sin él, "desconocida" solo en local y rechazo en cualquier otro lado', () => {
    const request = (url, headers) => new Request(url, { headers });
    assert.equal(clientIp(request('https://tienda.example/api/acceso', { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' })), '203.0.113.9');
    assert.equal(clientIp(request('https://tienda.example/api/acceso', { 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' })), null);
    assert.equal(clientIp(request('http://127.0.0.1:4321/api/acceso', {})), 'desconocida');
    assert.equal(clientIp(request('http://localhost:4321/api/acceso', {})), 'desconocida');
  });

  test('Migración 0006: tabla e índices; rechaza un hash mal formado y no toca los demás datos', () => {
    const store = memoryD1();
    const order = addOrder(store);
    const indexes = store.rows("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'access_attempts' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((row) => row.name);
    assert.deepEqual(indexes, ['access_attempts_ip', 'access_attempts_time']);
    assert.throws(() => store.db.prepare("INSERT INTO access_attempts (ip_hash, attempted_at) VALUES ('corto', '2026-11-20T00:00:00.000Z')").run(), /CHECK/);
    assert.deepEqual(store.rows('SELECT id FROM orders'), [{ id: order }]);
  });
});

describe('Quién puede descargar', () => {
  test('Según los estados reales de la confirmación: needs_review no quita el acceso; sin un pago vigente no hay descarga', async () => {
    const cases = [
      ['un pago aprobado', [{}], 'paid', true],
      ['aprobado con devolución parcial (marcado)', [{ refundedCents: 300 }], 'paid', true],
      ['dos aprobados (cobro duplicado)', [{}, {}], 'paid', true],
      ['aprobado y otro en disputa (marcado)', [{}, { status: 'in_mediation', statusDetail: null }], 'paid', true],
      ['devuelto', [{ status: 'refunded', statusDetail: 'refunded', refundedCents: 1000 }], 'refunded', false],
      ['en disputa', [{ status: 'in_mediation', statusDetail: null }], 'disputed', false],
      ['contracargo sin restitución', [{ status: 'charged_back', statusDetail: 'settled' }], 'charged_back', false],
      ['pendiente', [{ status: 'in_process', statusDetail: 'pending_contingency', dateApproved: null }], 'pending', false],
      ['rechazado', [{ status: 'rejected', statusDetail: 'cc_rejected_other_reason', dateApproved: null }], 'pending', false],
      ['pago no válido (importe)', [{ amountCents: 5 }], 'pending', false],
    ];
    for (const [name, payments, status, allowed] of cases) {
      const store = memoryD1();
      currentFile(store);
      const order = addOrder(store);
      for (const fields of payments) await applyPayment(store.d1, CONFIG, payment(order, fields), 'retorno');
      assert.equal(store.rows('SELECT status FROM orders WHERE id = ?', order)[0].status, status, name);
      const response = await openDownload(store.d1, bucket({ 'products/actual.pdf': '%PDF' }), order, 'guia');
      assert.equal(response !== null, allowed, name);
      assert.equal((await listDownloads(store.d1, [order])).length, allowed ? 1 : 0, name);
    }
  });

  test('Contracargo con restitución válida: vuelve a tener acceso', async () => {
    const store = memoryD1();
    currentFile(store);
    const order = addOrder(store);
    const charged = payment(order, { status: 'charged_back', statusDetail: 'settled' });
    await applyPayment(store.d1, CONFIG, charged, 'retorno');
    store.db.prepare(`INSERT INTO payment_events (id, order_id, mp_payment_id, status, status_detail, source, kind, actor, reason, evidence_ref)
      VALUES ('rest', ?, ?, 'charged_back', 'settled', 'panel', 'restitucion_contracargo', 'admin', 'Resuelto a favor de la tienda', 'caso 1')`).run(order, charged.id);
    store.db.prepare("UPDATE payments SET chargeback_restitution_event_id = 'rest', chargeback_restitution_detail = 'settled' WHERE payment_id = ?").run(charged.id);
    await applyPayment(store.d1, CONFIG, { ...charged, updatedAt: new Date(T0 + 99 * 60_000).toISOString() }, 'retorno');
    assert.ok(await openDownload(store.d1, bucket({ 'products/actual.pdf': '%PDF' }), order, 'guia'));
  });

  test('Pagado sin ningún pago vigente, ítem bloqueado, producto ajeno o sin archivo actual: no hay descarga', async () => {
    const store = memoryD1();
    const files = bucket({ 'products/actual.pdf': '%PDF', 'products/vieja.pdf': '%PDF-vieja' });
    store.db.exec("INSERT INTO products (id, slug, name, category_id) VALUES ('otro', 'otro', 'Otro', 'guias')");
    // Pedido marcado 'paid' a mano, sin pagos: el endurecimiento lo frena
    const misaligned = addOrder(store, { status: 'paid' });
    currentFile(store);
    assert.equal(await openDownload(store.d1, files, misaligned, 'guia'), null);
    const order = addOrder(store);
    await applyPayment(store.d1, CONFIG, payment(order), 'retorno');
    assert.ok(await openDownload(store.d1, files, order, 'guia'));
    assert.equal(await openDownload(store.d1, files, order, 'otro'), null);
    const blocked = addOrder(store, { blocked: 1 });
    await applyPayment(store.d1, CONFIG, payment(blocked), 'retorno');
    assert.equal(await openDownload(store.d1, files, blocked, 'guia'), null);
    // Sin archivo actual
    store.db.exec("UPDATE product_files SET is_current = 0");
    assert.equal(await openDownload(store.d1, files, order, 'guia'), null);
    // Con una versión nueva se entrega la actual, y el contador sube
    currentFile(store, 'guia', 'products/vieja.pdf', 2);
    const response = await openDownload(store.d1, files, order, 'guia');
    assert.equal(await response.text(), '%PDF-vieja');
    assert.match(response.headers.get('content-disposition'), /^attachment; filename="Gu-a-v2\.pdf"$/);
    assert.deepEqual(store.rows('SELECT download_count FROM order_items WHERE order_id = ?', order), [{ download_count: 2 }]);
    // Formas inválidas: nunca llegan a la base
    for (const [pedido, producto] of [['../x', 'guia'], [order.toUpperCase(), 'guia'], [order, '../guia'], [order, 'GUIA']]) {
      assert.equal(await openDownload(store.d1, files, pedido, producto), null, `${pedido} ${producto}`);
    }
  });
});
