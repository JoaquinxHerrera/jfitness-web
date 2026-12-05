// Botón de arrepentimiento sin Worker (migración 0010, src/lib/withdrawal.ts y la vista del panel):
// registro y código, límites, email con Resend simulado (un solo intento, sin reintentos) y la vista de
// solo lectura del panel, también en la operación local. SQLite en memoria con las migraciones reales.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { EMAIL_TIMEOUT_MS } from '../../src/lib/email.ts';
import {
  CODE, normalizeOperation, normalizeWithdrawalEmail, registerWithdrawal, sendWithdrawalEmail, WITHDRAWAL_LIMITS, findWithdrawal,
} from '../../src/lib/withdrawal.ts';
import { clearAccessKeys } from '../src/access.ts';
import { handleRequest } from '../src/index.ts';
import { protectedRoutes } from '../src/routes.ts';
import { accessEnv, HOST, newKey, startAccess, token } from './access-mock.mjs';
import { memoryD1 } from './d1-memory.mjs';
import { startResend } from './resend-mock.mjs';

const SECRET = randomBytes(32).toString('base64url');
const KEY = newKey('clave-arrepentimiento');
const T0 = Date.parse('2026-12-05T15:00:00.000Z');
const MIN = 60_000;
let resend;
let access;
let store;

before(async () => { resend = await startResend(); access = await startAccess([KEY]); });
after(async () => { await resend.close(); await access.close(); });
beforeEach(() => { store = memoryD1(); resend.reset(); clearAccessKeys(); });

const config = () => ({ apiKey: 're_prueba', api: resend.base, from: 'JFitness <tienda@example.com>', storeUrl: 'https://tienda.example', secret: SECRET, timeoutMs: EMAIL_TIMEOUT_MS });
const rows = () => store.rows('SELECT * FROM withdrawal_requests ORDER BY created_at, id');
const register = (email, { ip = '198.51.100.7', operation = null, cfg = config(), now = T0, limits = WITHDRAWAL_LIMITS } = {}) =>
  registerWithdrawal(store.d1, cfg, { email, operation, ip }, SECRET, now, limits);

describe('Migración 0010', () => {
  test('La tabla rechaza códigos, ids, emails y estados con otra forma', () => {
    const insert = (fields) => {
      const row = { id: 'a'.repeat(32), code: 'ARR-ABCD-2345', email: 'yo@example.com', created_at: '2026-12-05T00:00:00.000Z', updated_at: '2026-12-05T00:00:00.000Z', email_status: 'pendiente', ...fields };
      store.db.prepare('INSERT INTO withdrawal_requests (id, code, email, created_at, updated_at, email_status, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, row.code, row.email, row.created_at, row.updated_at, row.email_status, row.ip_hash ?? null);
    };
    insert({});
    assert.throws(() => insert({ id: 'b'.repeat(32) }), /UNIQUE/); // mismo código
    assert.throws(() => insert({ id: 'c'.repeat(32), code: 'ARR-abcd-2345' }), /CHECK/);
    assert.throws(() => insert({ id: 'corto', code: 'ARR-ABCD-2346' }), /CHECK/);
    assert.throws(() => insert({ id: 'f'.repeat(32), code: 'ARR-A-BC-2349' }), /CHECK/);
    assert.throws(() => insert({ id: 'd'.repeat(32), code: 'ARR-ABCD-2347', email_status: 'aprobado' }), /CHECK/);
    assert.throws(() => insert({ id: 'e'.repeat(32), code: 'ARR-ABCD-2348', ip_hash: '1.2.3.4' }), /CHECK/);
    assert.equal(rows().length, 1);
  });
});

describe('Solicitud', () => {
  test('Normaliza el email y el número de operación; rechaza formatos inválidos', () => {
    assert.equal(normalizeWithdrawalEmail('  Yo@Example.COM '), 'yo@example.com');
    assert.equal(normalizeWithdrawalEmail('sin-arroba'), null);
    assert.equal(normalizeOperation(''), '');
    assert.equal(normalizeOperation(' #192307171877 '), '192307171877');
    assert.equal(normalizeOperation('12 34'), null);
    assert.equal(normalizeOperation('<b>'), null);
  });

  test('Registra la solicitud con un código, manda un solo email con ese código y guarda el resultado', async () => {
    const record = await register('yo@example.com', { operation: '192307171877' });
    assert.equal(record.status, 'registrada');
    assert.match(record.code, CODE);
    assert.equal(record.emailStatus, 'pendiente');
    const [row] = rows();
    assert.equal(row.email, 'yo@example.com');
    assert.equal(row.operation, '192307171877');
    assert.match(row.ip_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(row).includes('198.51.100.7'), 'la IP no se guarda');

    assert.equal(await sendWithdrawalEmail(store.d1, config(), record.id, T0 + MIN), 'enviado');
    assert.equal(resend.state.delivered.length, 1);
    const { body, key } = resend.state.delivered[0];
    assert.deepEqual(body.to, ['yo@example.com']);
    assert.equal(key, `arrepentimiento-${record.id}`);
    assert.equal(body.reply_to, 'contacto@jotafitness.com.ar', 'las respuestas van a contacto@');
    assert.ok(body.subject.includes(record.code) && body.text.includes(record.code) && body.html.includes(record.code));
    assert.match(body.text, /5 días hábiles/);
    assert.match(body.text, /12:00 \(hora argentina\)/); // 15:00 UTC
    const [sent] = rows();
    assert.equal(sent.email_status, 'enviado');
    assert.ok(sent.provider_message_id && sent.email_sent_at);

    // Una sola vez: no se manda de nuevo
    assert.equal(await sendWithdrawalEmail(store.d1, config(), record.id), 'sin_envio');
    assert.equal(resend.state.requests.length, 1);
    // La constancia muestra código, fecha y estado real del email, nunca la dirección
    assert.deepEqual(await findWithdrawal(store.d1, record.code), { code: record.code, created_at: record.createdAt, email_status: 'enviado' });
    assert.equal(await findWithdrawal(store.d1, 'ARR-0000-0000'), null);
    assert.equal(await findWithdrawal(store.d1, "x' OR 1=1"), null);
  });

  test('Si el email falla queda fallido, sin reintentos; sin configuración se registra igual sin email', async () => {
    resend.state.mode = 'error';
    const failed = await register('yo@example.com');
    assert.equal(await sendWithdrawalEmail(store.d1, config(), failed.id), 'fallido');
    assert.equal(rows()[0].email_status, 'fallido');
    assert.ok(rows()[0].email_error);
    assert.equal(await sendWithdrawalEmail(store.d1, config(), failed.id), 'sin_envio');
    assert.equal(resend.state.requests.length, 1);

    resend.reset();
    const unconfigured = await register('otra@example.com', { cfg: null });
    assert.equal(unconfigured.status, 'registrada');
    assert.equal(unconfigured.emailStatus, 'sin_configuracion');
    assert.equal(await sendWithdrawalEmail(store.d1, null, unconfigured.id), 'sin_envio');
    assert.equal(resend.state.requests.length, 0);
  });

  test('Límites: 10 solicitudes por hora por IP; emails 3 por día por dirección (después se registra igual, limitado)', async () => {
    const results = [];
    for (let index = 0; index < WITHDRAWAL_LIMITS.perIpHour + 1; index += 1) results.push(await register(`e${index}@example.com`, { now: T0 + index }));
    assert.deepEqual(results.map((r) => r.status), [...Array(WITHDRAWAL_LIMITS.perIpHour).fill('registrada'), 'limitada']);
    // Otra IP sí entra; y pasada la hora, la primera también
    assert.equal((await register('x@example.com', { ip: '203.0.113.9', now: T0 + 20 })).status, 'registrada');
    assert.equal((await register('y@example.com', { now: T0 + 61 * MIN })).status, 'registrada');

    store = memoryD1();
    const same = [];
    for (let index = 0; index < 4; index += 1) same.push(await register('yo@example.com', { ip: `ip-${index}`, now: T0 + index }));
    assert.deepEqual(same.map((r) => r.emailStatus), ['pendiente', 'pendiente', 'pendiente', 'limitado']);
    assert.equal(rows().length, 4, 'la solicitud limitada igual queda registrada');
    assert.equal(await sendWithdrawalEmail(store.d1, config(), same[3].id), 'sin_envio');
  });
});

test('Topes globales: solicitudes por hora y por día, y emails por hora y por día', async () => {
  const small = { ...WITHDRAWAL_LIMITS, globalHour: 3, globalDay: 5, emailsHour: 2, emailsDay: 3, storeEmailsDay: 100 };
  const at = (index, now) => register(`g${index}@example.com`, { ip: `ip-${index}`, now, limits: small });
  const first = [];
  for (let index = 0; index < 4; index += 1) first.push(await at(index, T0 + index));
  // 3 por hora en total, aunque cada una venga de otra IP; de esas, 2 con email por hora
  assert.deepEqual(first.map((r) => r.status), ['registrada', 'registrada', 'registrada', 'limitada']);
  assert.deepEqual(first.slice(0, 3).map((r) => r.emailStatus), ['pendiente', 'pendiente', 'limitado']);
  // Una hora después entran 2 más (5 en 24 horas) y la sexta no; el email llega a su tope diario (3)
  const later = [];
  for (let index = 10; index < 13; index += 1) later.push(await at(index, T0 + 61 * MIN + index));
  assert.deepEqual(later.map((r) => r.status), ['registrada', 'registrada', 'limitada']);
  assert.deepEqual(later.slice(0, 2).map((r) => r.emailStatus), ['pendiente', 'limitado']);
  assert.equal(rows().length, 5);
  // Pasadas 24 horas vuelve a entrar
  assert.equal((await at(20, T0 + 25 * 60 * MIN)).status, 'registrada');
});

test('Emails: el formulario cede ante los demás emails de la tienda (email_log) y nunca los bloquea', async () => {
  const small = { ...WITHDRAWAL_LIMITS, storeEmailsDay: 3 };
  const now = new Date(T0).toISOString();
  // 2 emails de la tienda en las últimas 24 horas (recuperaciones enviadas)
  for (let index = 1; index <= 2; index += 1) {
    store.db.prepare(`INSERT INTO email_log (id, kind, recovery_request_id, email_hash, send_key, status, attempts, created_at, updated_at, sent_at)
      VALUES (?, 'recuperacion', ?, ?, ?, 'enviado', 1, ?, ?, ?)`).run(String(index).repeat(32), index, 'c'.repeat(64), String(index + 2).repeat(32), now, now, now);
  }
  // 2 + 1 de arrepentimiento = 3: el primero entra con email; el segundo, sin email (pero registrado)
  const results = [];
  for (let index = 0; index < 2; index += 1) results.push(await register(`s${index}@example.com`, { ip: `ip-${index}`, now: T0 + MIN + index, limits: small }));
  assert.deepEqual(results.map((r) => [r.status, r.emailStatus]), [['registrada', 'pendiente'], ['registrada', 'limitado']]);
  // Los emails de la tienda no cambian: el formulario no toca email_log
  assert.equal(store.rows('SELECT count(*) AS n FROM email_log')[0].n, 2);
});

describe('Panel', () => {
  async function panelGet(env, path) {
    const call = (req) => handleRequest(req, env, protectedRoutes, 'nonce');
    const jwt = token(KEY);
    const first = await call(new Request(`https://${HOST}/`, { headers: { host: HOST, 'cf-access-jwt-assertion': jwt } }));
    const cookie = first.headers.getSetCookie().find((line) => line.startsWith('__Host-jf_admin=')).split(';')[0];
    return call(new Request(`https://${HOST}${path}`, { headers: { host: HOST, 'cf-access-jwt-assertion': jwt, cookie } }));
  }

  test('Lista las solicitudes con los pedidos de ese email y sus descargas, sin acciones; también en la operación local', async () => {
    store.db.prepare("INSERT INTO orders (id, buyer_email, status, total_cents, access_token_hash, paid_at) VALUES (?, 'yo@example.com', 'paid', 1000, 'h1', '2026-12-04 10:00:00')").run('f'.repeat(32));
    store.db.prepare("INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents, download_count) VALUES ('i1', ?, 'guia', 'Guía', 1000, 2)").run('f'.repeat(32));
    const record = await register('yo@example.com', { operation: '555' });
    await register('<script>@example.com', { ip: 'otra' });

    for (const extra of [{}, { OPERACION_LOCAL: 'preparacion' }]) {
      const response = await panelGet(accessEnv(store.d1, access.certsUrl, extra), '/withdrawals');
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.ok(html.includes(record.code));
      assert.ok(html.includes(`/orders/${'f'.repeat(32)}`));
      assert.match(html, /2 descargas/);
      assert.match(html, /Sin pedidos con ese email/);
      assert.ok(!html.includes('<script>@'), 'los datos se escapan');
      assert.ok(!/<form[^>]*action="\/withdrawals/.test(html), 'sin acciones');
    }
    assert.ok(!protectedRoutes.some((route) => route.path.startsWith('/withdrawals') && route.method !== 'GET'));
  });
});
