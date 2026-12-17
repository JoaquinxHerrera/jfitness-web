// Genera db/seed.sql a partir de db/seed/*.json. Solo se usa para cargar la base inicial.
import { readFileSync, writeFileSync } from 'node:fs';

const read = (name) => JSON.parse(readFileSync(new URL(`../db/seed/${name}.json`, import.meta.url), 'utf8'));
const text = (value) => (value === null || value === undefined ? 'NULL' : `'${String(value).replaceAll("'", "''")}'`);

const categories = read('categories');
const products = read('products');
const content = ['home', 'coaching', 'settings'].map((key) => ({ key, value: read(key) }));

const lines = [
  // Categorías y productos solo se agregan si faltan: lo cargado desde el panel no se pisa
  ...categories.map((c) => `INSERT OR IGNORE INTO categories (id, slug, name, position) VALUES (${text(c.id)}, ${text(c.slug)}, ${text(c.name)}, ${c.position});`),
  ...products.map((p) => `INSERT OR IGNORE INTO products (id, slug, name, description, price_cents, currency, price_usd_cents, category_id, image, featured, status) VALUES (${text(p.id)}, ${text(p.slug)}, ${text(p.name)}, ${text(p.description)}, ${p.priceCents ?? 'NULL'}, ${text(p.currency)}, ${p.priceUsdCents ?? 'NULL'}, ${text(p.categoryId)}, ${text(p.image)}, ${p.featured ? 1 : 0}, ${text(p.status)});`),
  ...content.map((c) => `INSERT OR REPLACE INTO content (key, value) VALUES (${text(c.key)}, ${text(JSON.stringify(c.value))});`),
];

writeFileSync(new URL('../db/seed.sql', import.meta.url), `${lines.join('\n')}\n`);
console.log(`seed.sql: ${lines.length} registros`);
