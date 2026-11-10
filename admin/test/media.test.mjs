// Pruebas de productos, parte 6: fallas del depósito y de la base al cambiar una portada. Un Worker
// real no deja provocarlas, así que usan un depósito y una base simulados que registran cada
// operación y fallan donde se les indica. No levantan Worker ni usan Wrangler.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { detectCover, isPanelCover, removeCover, replaceCover } from '../src/media.ts';
import { missingForPublish } from '../src/products.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const ID = 'guia-de-definicion';
const OLD_NAME = '123e4567-e89b-42d3-a456-426614174000';
const OLD = `/media/covers/${OLD_NAME}.png`;
const NEW = '323e4567-e89b-42d3-a456-426614174000';
const type = detectCover(PNG);

function fakeEnv({ batchFails = false, changes = 1, deleteFails = [] } = {}) {
  const log = [];
  const statement = (query) => ({ query, bind: (...args) => ({ query, args, run: async () => { log.push(['run', query, args]); } }) });
  return {
    log,
    env: {
      MEDIA: {
        put: async (key) => { log.push(['put', key]); },
        delete: async (key) => {
          log.push(['delete', key]);
          if (deleteFails.some((part) => key.includes(part))) throw new Error('el depósito no responde');
        },
      },
      DB: {
        prepare: statement,
        batch: async (statements) => {
          log.push(['batch', statements.map((item) => item.query)]);
          if (batchFails) throw new Error('la base no responde');
          return [{ meta: { changes } }];
        },
      },
    },
  };
}

const deleted = (log) => log.filter(([kind]) => kind === 'delete').map(([, key]) => key);
const logged = (errors, key) => errors.mock.calls.some((call) => String(call.arguments[0]).includes(key));

describe('Fallas del depósito y de la base', () => {
  test('La nueva se guarda antes de tocar la base, y la anterior se borra solo después', async () => {
    const { env, log } = fakeEnv();
    assert.equal(await replaceCover(env, 'prueba', ID, OLD, type, PNG, NEW), true);
    assert.deepEqual(log.map(([kind, key]) => (kind === 'batch' ? kind : `${kind} ${key}`)), [`put covers/${NEW}.png`, 'batch', `delete covers/${OLD_NAME}.png`]);
  });

  test('Si la base falla, se borra la portada nueva y la anterior queda intacta', async () => {
    const { env, log } = fakeEnv({ batchFails: true });
    await assert.rejects(replaceCover(env, 'prueba', ID, OLD, type, PNG, NEW), /la base no responde/);
    assert.deepEqual(deleted(log), [`covers/${NEW}.png`]);
  });

  test('Si el producto cambió en el medio, se borra la nueva y no se toca la anterior', async () => {
    const { env, log } = fakeEnv({ changes: 0 });
    assert.equal(await replaceCover(env, 'prueba', ID, OLD, type, PNG, NEW), false);
    assert.deepEqual(deleted(log), [`covers/${NEW}.png`]);
  });

  test('Si no se puede borrar la anterior, el cambio queda y el archivo queda anotado', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const { env, log } = fakeEnv({ deleteFails: [OLD_NAME] });
    assert.equal(await replaceCover(env, 'prueba', ID, OLD, type, PNG, NEW), true);
    // Después del borrado fallido no se revierte nada: solo se agrega la anotación
    const runs = log.filter(([kind]) => kind === 'run');
    assert.equal(runs.length, 1);
    assert.ok(runs[0][1].startsWith('INSERT INTO admin_audit_log'));
    assert.deepEqual(runs[0][2].slice(1), ['prueba', 'portada_sin_borrar', `${ID} covers/${OLD_NAME}.png`]);
    assert.ok(logged(errors, `covers/${OLD_NAME}.png`));
  });

  test('Si la base falla y tampoco se puede borrar la nueva, queda anotada', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const { env } = fakeEnv({ batchFails: true, deleteFails: [NEW] });
    await assert.rejects(replaceCover(env, 'prueba', ID, OLD, type, PNG, NEW), /la base no responde/);
    assert.ok(logged(errors, `covers/${NEW}.png`));
  });

  test('Quitar una portada que no se puede borrar del depósito la deja anotada', async (t) => {
    const errors = t.mock.method(console, 'error', () => {});
    const { env, log } = fakeEnv({ deleteFails: [OLD_NAME] });
    assert.equal(await removeCover(env, 'prueba', ID, OLD), true);
    assert.ok(log.some(([kind, , args]) => kind === 'run' && args[2] === 'portada_sin_borrar'));
    assert.ok(logged(errors, `covers/${OLD_NAME}.png`));
  });

  test('Una imagen anterior que no está en el depósito no se intenta borrar', async () => {
    const { env, log } = fakeEnv();
    assert.equal(await replaceCover(env, 'prueba', ID, '/img/productos/recetas.webp', type, PNG, NEW), true);
    assert.deepEqual(deleted(log), []);
  });
});

describe('Qué cuenta como portada', () => {
  test('Solo una ruta con la forma exacta que genera el panel cuenta como portada para publicar', () => {
    const ready = { name: 'Guía', description: 'Lista', price_cents: 100 };
    for (const extension of ['jpg', 'png', 'webp']) {
      const image = `/media/covers/${OLD_NAME}.${extension}`;
      assert.equal(isPanelCover(image), true, image);
      assert.deepEqual(missingForPublish({ ...ready, image }, true), [], image);
    }
    const invalid = [
      null, '', '/img/productos/recetas.webp', '/media/otra-cosa', '/media/covers/x.svg', `/media/covers/${OLD_NAME}.svg`,
      `/media/covers/${OLD_NAME}.gif`, `/media/covers/${OLD_NAME}.PNG`, `/media/covers/${OLD_NAME}`, `/media/otro/${OLD_NAME}.png`,
      `/media/covers/../covers/${OLD_NAME}.png`, `/media/covers/${OLD_NAME}.png/extra`, `/media/covers/${OLD_NAME.toUpperCase()}.png`, `https://ejemplo.com/media/covers/${OLD_NAME}.png`,
    ];
    for (const image of invalid) {
      assert.equal(isPanelCover(image), false, String(image));
      assert.deepEqual(missingForPublish({ ...ready, image }, true), ['Portada'], String(image));
    }
  });
});

// Las condiciones de concurrencia están en el SQL, y las pruebas contra el Worker chocan antes con
// los controles de la ruta. Acá se corren las sentencias reales de media.ts contra SQLite en memoria,
// con las migraciones reales, para que quitar una condición se note
const MIGRATIONS = new URL('../../migrations/', import.meta.url);

function sqliteEnv() {
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
  const run = (query, args) => db.prepare(query).run(...args);
  return {
    db,
    env: {
      MEDIA: { put: async () => {}, delete: async () => {} },
      DB: {
        prepare: (query) => ({ bind: (...args) => ({ query, args, run: async () => run(query, args) }) }),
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
  test('La base no deja reemplazar la portada de un archivado, pisar una que cambió ni quitar la de un publicado', async () => {
    const { env, db } = sqliteEnv();
    const OTHER = '423e4567-e89b-42d3-a456-426614174000';
    db.exec("INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
    const add = db.prepare("INSERT INTO products (id, slug, name, category_id, image, status, archived_at) VALUES (?, ?, 'Guía', 'guias', ?, ?, ?)");
    add.run('borrador', 'borrador', OLD, 'draft', null);
    add.run('archivado', 'archivado', OLD, 'draft', '2026-11-01 00:00:00');
    add.run('publicado', 'publicado', OLD, 'published', null);
    const image = (id) => db.prepare('SELECT image FROM products WHERE id = ?').get(id).image;
    const audits = () => db.prepare("SELECT action, detail FROM admin_audit_log ORDER BY action, detail").all().map((row) => `${row.action} ${row.detail}`);

    // Lo permitido se aplica: las condiciones no bloquean todo
    assert.equal(await replaceCover(env, 'prueba', 'borrador', OLD, type, PNG, NEW), true, 'reemplazar en un borrador');
    assert.equal(image('borrador'), `/media/covers/${NEW}.png`);

    // Una portada que cambió desde que se leyó no se pisa
    assert.equal(await replaceCover(env, 'prueba', 'borrador', OLD, type, PNG, OTHER), false, 'portada que cambió');
    assert.equal(image('borrador'), `/media/covers/${NEW}.png`, 'portada que cambió');

    // Un archivado no cambia su portada
    assert.equal(await replaceCover(env, 'prueba', 'archivado', OLD, type, PNG, OTHER), false, 'archivado');
    assert.equal(image('archivado'), OLD, 'archivado');

    // Un publicado no se queda sin portada
    assert.equal(await removeCover(env, 'prueba', 'publicado', OLD), false, 'publicado');
    assert.equal(image('publicado'), OLD, 'publicado');

    // Solo lo aplicado queda registrado
    assert.deepEqual(audits(), ['portada_subida borrador']);
  });
});
