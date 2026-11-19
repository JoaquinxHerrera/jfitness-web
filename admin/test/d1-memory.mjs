// D1 en memoria para las pruebas sin Worker (etapa B): SQLite con las migraciones reales, claves
// foráneas activas, cada batch como transacción y cada llamada a la base contada.
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);

export function memoryD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec('BEGIN');
    db.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));
    db.exec('COMMIT');
  }
  db.exec("INSERT INTO categories (id, slug, name) VALUES ('guias', 'guias', 'Guías')");
  db.exec("INSERT INTO products (id, slug, name, category_id) VALUES ('guia', 'guia', 'Guía', 'guias')");
  const state = { calls: 0, failNextBatch: null };
  const execute = ({ query, args }) => {
    const statement = db.prepare(query);
    if (statement.columns().length) {
      const results = statement.all(...args).map((row) => ({ ...row }));
      return { results, meta: { changes: results.length } };
    }
    return { results: [], meta: { changes: Number(statement.run(...args).changes) } };
  };
  const bound = (query, args) => ({
    query,
    args,
    run: async () => { state.calls += 1; return execute({ query, args }); },
    all: async () => { state.calls += 1; return execute({ query, args }); },
    first: async (column) => { state.calls += 1; const row = execute({ query, args }).results[0] ?? null; return column ? row?.[column] ?? null : row; },
  });
  const d1 = {
    prepare: (query) => ({ ...bound(query, []), bind: (...args) => bound(query, args) }),
    batch: async (statements) => {
      state.calls += 1;
      if (state.failNextBatch) { const error = state.failNextBatch; state.failNextBatch = null; throw error; }
      db.exec('BEGIN');
      try {
        const results = statements.map(execute);
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const rows = (query, ...args) => db.prepare(query).all(...args).map((row) => ({ ...row }));
  return { db, d1, state, rows };
}
