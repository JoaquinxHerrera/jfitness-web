// Pruebas de productos, parte 8: PDFs sin Worker. Validación del pedido, el conteo de bytes mientras
// el PDF pasa al depósito, fallas del depósito y de la base, y las condiciones del SQL contra SQLite
// en memoria con las migraciones reales. Un Worker real no deja provocar esas fallas.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { addVersion, checkFileName, downloadPdf, IncompleteUpload, MAX_PDF_BYTES, PDF_ERRORS, readPdf, storePdf } from '../src/files.ts';

const PDF = Buffer.from('%PDF-1.4\n%prueba\n%%EOF\n');
const ID = 'guia-de-definicion';
const NEW = '523e4567-e89b-42d3-a456-426614174000';

// Un pedido como lo ve el Worker: encabezados y un cuerpo que llega en las partes indicadas
function request(chunks, { name = 'guia.pdf', type = 'application/pdf', length } = {}) {
  const parts = chunks.map((chunk) => new Uint8Array(Buffer.from(chunk)));
  const size = length ?? parts.reduce((total, part) => total + part.byteLength, 0);
  const headers = new Headers({ 'content-length': String(size) });
  if (name !== null) headers.set('x-file-name', encodeURIComponent(name));
  if (type !== null) headers.set('content-type', type);
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (parts.length) controller.enqueue(parts.shift());
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return { request: { headers, body: size === 0 && !parts.length ? null : body }, cancelled: () => cancelled };
}

// Un depósito simulado que lee el stream completo, como el real, y registra lo guardado y cuántos
// bytes le llegaron, aunque la subida termine fallando
function fakeFiles({ putFails = false, deleteFails = false } = {}) {
  const stored = new Map();
  const log = [];
  const files = {
    stored,
    log,
    received: 0,
    FILES: {
      put: async (key, readable) => {
        log.push(['put', key]);
        const chunks = [];
        const reader = readable.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          files.received += value.byteLength;
          chunks.push(Buffer.from(value));
        }
        if (putFails) throw new Error('el depósito no responde');
        stored.set(key, Buffer.concat(chunks));
      },
      delete: async (key) => {
        log.push(['delete', key]);
        if (deleteFails) throw new Error('el depósito no responde');
        stored.delete(key);
      },
    },
  };
  return files;
}
const transform = () => new TransformStream();

describe('Pedido de subida', () => {
  test('Un PDF válido pasa la revisión aunque la firma llegue partida', async () => {
    const { request: pdf } = request(['%P', 'DF', '-1.4\n', 'resto']);
    const upload = await readPdf(pdf);
    assert.equal(upload.ok, true);
    assert.equal(upload.fileName, 'guia.pdf');
    assert.equal(upload.size, 14);
  });

  test('Nombre, tipo, tamaño y firma se revisan, y lo que no es un PDF deja de leerse', async () => {
    const cases = [
      [request([PDF], { name: null }), PDF_ERRORS.name, 422],
      [request([PDF], { name: 'guia.txt' }), PDF_ERRORS.name, 422],
      [request([PDF], { name: 'guia' }), PDF_ERRORS.name, 422],
      [request([PDF], { type: 'image/png' }), PDF_ERRORS.type, 422],
      [request([PDF], { type: null }), PDF_ERRORS.type, 422],
      [request([PDF], { type: 'application/pdf; charset=utf-8' }), PDF_ERRORS.type, 422],
      [request([PDF], { length: MAX_PDF_BYTES + 1 }), PDF_ERRORS.size, 413],
      [request([], {}), PDF_ERRORS.empty, 422],
      [request(['<html><script>alert(1)</script>']), PDF_ERRORS.content, 422],
      [request(['%PD']), PDF_ERRORS.content, 422],
      [request(['%PDF']), PDF_ERRORS.content, 422],
    ];
    for (const [{ request: pdf }, error, status] of cases) {
      assert.deepEqual(await readPdf(pdf), { ok: false, error, status }, error);
    }
    const bad = request(['GIF89a', 'mucho más contenido']);
    await readPdf(bad.request);
    assert.equal(bad.cancelled(), true, 'el resto del cuerpo no se lee');
  });

  test('El nombre se acepta solo si es un nombre de PDF, sin rutas ni caracteres de control', () => {
    for (const name of ['guia.pdf', 'Guía Final.PDF', 'recetas (v2).pdf', 'x'.repeat(196) + '.pdf']) {
      assert.equal(checkFileName(encodeURIComponent(name)), name, name);
    }
    for (const raw of [null, '', '%20', 'guia.pdf.exe', '..%2Fguia.pdf', 'a%5Cguia.pdf', 'guia%00.pdf', 'gu%0Aia.pdf', '%E0%A4%A.pdf', encodeURIComponent('x'.repeat(197) + '.pdf')]) {
      assert.equal(checkFileName(raw), null, String(raw));
    }
  });
});

describe('Paso al depósito', () => {
  const upload = async (chunks, length) => {
    const { request: pdf } = request(chunks, { length });
    return readPdf(pdf);
  };

  test('El PDF llega al depósito completo, tal cual, sin juntarse antes', async () => {
    const files = fakeFiles();
    await storePdf(files, 'products/a.pdf', await upload(['%PDF-1.4\n', 'parte dos\n', 'parte tres\n']), transform);
    assert.equal(files.stored.get('products/a.pdf').toString(), '%PDF-1.4\nparte dos\nparte tres\n');
  });

  test('Un cuerpo más largo que lo declarado se corta y no se guarda', async () => {
    const files = fakeFiles();
    await assert.rejects(storePdf(files, 'products/a.pdf', await upload(['%PDF-1.4\n', 'de más'], 12), transform), IncompleteUpload);
    assert.equal(files.stored.size, 0);
    // Se corta antes de mandar el exceso: al depósito nunca le llega más de lo declarado
    assert.ok(files.received <= 12, `recibió ${files.received} bytes`);
  });

  test('Un cuerpo más corto que lo declarado se corta y no se guarda', async () => {
    const files = fakeFiles();
    await assert.rejects(storePdf(files, 'products/a.pdf', await upload(['%PDF-1.4\n', 'corto'], 100), transform), IncompleteUpload);
    assert.equal(files.stored.size, 0);
  });
});

// Una base simulada que registra cada operación y falla donde se le indica
function fakeEnv({ batchFails = false, changes = 1, deleteFails = false } = {}) {
  const files = fakeFiles({ deleteFails });
  const log = files.log;
  const statement = (query) => ({ query, bind: (...args) => ({ query, args, run: async () => { log.push(['run', query, args]); } }) });
  return {
    log,
    env: {
      FILES: files.FILES,
      DB: {
        prepare: statement,
        batch: async (statements) => {
          log.push(['batch']);
          if (batchFails) throw new Error('la base no responde');
          return statements.map((_, index) => ({ meta: { changes: index === 0 ? changes : 0 } }));
        },
      },
    },
  };
}
const write = (log) => async (key) => { log.push(['write', key]); };
const deleted = (log) => log.filter(([kind]) => kind === 'delete').map(([, key]) => key);

describe('Fallas del depósito y de la base', () => {
  test('El PDF se guarda antes de tocar la base y no se borra nada', async () => {
    const { env, log } = fakeEnv();
    assert.equal(await addVersion(env, 'prueba', ID, 'guia.pdf', 10, write(log), NEW), true);
    assert.deepEqual(log.map(([kind, key]) => (key ? `${kind} ${key}` : kind)), [`write products/${NEW}.pdf`, 'batch']);
  });

  test('Si la base falla, se borra el PDF nuevo y nada más', async () => {
    const { env, log } = fakeEnv({ batchFails: true });
    await assert.rejects(addVersion(env, 'prueba', ID, 'guia.pdf', 10, write(log), NEW), /la base no responde/);
    assert.deepEqual(deleted(log), [`products/${NEW}.pdf`]);
  });

  test('Si el producto se archivó en el medio, se borra el PDF nuevo', async () => {
    const { env, log } = fakeEnv({ changes: 0 });
    assert.equal(await addVersion(env, 'prueba', ID, 'guia.pdf', 10, write(log), NEW), false);
    assert.deepEqual(deleted(log), [`products/${NEW}.pdf`]);
  });

  test('Si no se puede borrar el PDF nuevo sin usar, queda anotado', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const { env, log } = fakeEnv({ changes: 0, deleteFails: true });
    assert.equal(await addVersion(env, 'prueba', ID, 'guia.pdf', 10, write(log), NEW), false);
    const runs = log.filter(([kind]) => kind === 'run');
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0][2].slice(1), ['prueba', 'pdf_sin_borrar', `${ID} products/${NEW}.pdf`]);
    assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes(`products/${NEW}.pdf`)));
  });

  test('Si el depósito falla, la base no se toca', async () => {
    const { env, log } = fakeEnv();
    await assert.rejects(addVersion(env, 'prueba', ID, 'guia.pdf', 10, async () => { throw new Error('el depósito no responde'); }, NEW), /el depósito no responde/);
    assert.ok(!log.some(([kind]) => kind === 'batch'));
  });
});

// Las sentencias reales de files.ts contra SQLite en memoria, con las migraciones reales
const MIGRATIONS = new URL('../../migrations/', import.meta.url);

function sqliteEnv() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  const run = (query, args) => db.prepare(query).run(...args);
  const files = fakeFiles();
  return {
    db,
    files,
    env: {
      // Como KV con { type: 'stream' }: el contenido por partes, o null si la clave no existe
      FILES: { ...files.FILES, get: async (key, options) => (options?.type === 'stream' && files.stored.has(key) ? new Blob([files.stored.get(key)]).stream() : null) },
      DB: {
        prepare: (query) => ({
          bind: (...args) => ({ query, args, run: async () => run(query, args), first: async () => db.prepare(query).get(...args) ?? null, all: async () => ({ results: db.prepare(query).all(...args) }) }),
        }),
        // Como en D1, el lote es una transacción
        batch: async (statements) => {
          db.exec('BEGIN');
          try {
            const results = statements.map(({ query, args }) => ({ meta: { changes: Number(run(query, args).changes) } }));
            db.exec('COMMIT');
            return results;
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
        },
      },
    },
  };
}

describe('Condiciones de la base', () => {
  test('Cada versión nueva queda como única actual, las anteriores se conservan y un archivado no cambia', async () => {
    const { env, db } = sqliteEnv();
    db.exec("INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    const add = db.prepare("INSERT INTO products (id, slug, name, category_id, archived_at) VALUES (?, ?, 'Guía', 'guias', ?)");
    add.run('borrador', 'borrador', null);
    add.run('archivado', 'archivado', '2026-11-01 00:00:00');
    db.exec("INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('viejo', 'archivado', 1, 'products/viejo.pdf', 'viejo.pdf', 5, 1)");
    const versions = (id) => db.prepare('SELECT version, is_current, file_name FROM product_files WHERE product_id = ? ORDER BY version').all(id).map((row) => `v${row.version}${row.is_current ? '*' : ''} ${row.file_name}`);
    const keep = async () => {};

    for (const [index, name] of ['uno.pdf', 'dos.pdf', 'tres.pdf'].entries()) {
      assert.equal(await addVersion(env, 'prueba', 'borrador', name, 10 + index, keep, `${index}23e4567-e89b-42d3-a456-426614174000`), true, name);
    }
    assert.deepEqual(versions('borrador'), ['v1 uno.pdf', 'v2 dos.pdf', 'v3* tres.pdf']);

    // Un archivado no suma versiones ni cambia la actual
    assert.equal(await addVersion(env, 'prueba', 'archivado', 'nuevo.pdf', 10, keep, NEW), false);
    assert.deepEqual(versions('archivado'), ['v1* viejo.pdf']);

    // Solo lo aplicado queda registrado, con su versión y su archivo
    const audits = db.prepare("SELECT detail FROM admin_audit_log WHERE action = 'pdf_subido' ORDER BY detail").all().map((row) => row.detail);
    assert.deepEqual(audits, [0, 1, 2].map((index) => `borrador v${index + 1} products/${index}23e4567-e89b-42d3-a456-426614174000.pdf`));
  });

  test('Solo se descarga una versión del producto indicado, como adjunto con su nombre', async () => {
    const { env, db, files } = sqliteEnv();
    db.exec("INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías'); INSERT INTO products (id, slug, name, category_id) VALUES ('a', 'a', 'A', 'guias'), ('b', 'b', 'B', 'guias')");
    db.exec("INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current) VALUES ('fa', 'a', 1, 'products/fa.pdf', 'Guía \"final\" (v1).pdf', 24, 1)");
    files.stored.set('products/fa.pdf', PDF);
    const response = await downloadPdf(env, 'a', 'fa');
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="Gu_a _final_ (v1).pdf"; filename*=UTF-8''Gu%C3%ADa%20%22final%22%20%28v1%29.pdf`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PDF);
    assert.equal(await downloadPdf(env, 'b', 'fa'), null, 'de otro producto');
    assert.equal(await downloadPdf(env, 'a', 'products/fa.pdf'), null, 'por clave del depósito');
    assert.equal(await downloadPdf(env, 'a', 'no-existe'), null, 'inexistente');
  });
});
