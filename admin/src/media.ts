// Portadas de productos. Se suben desde el panel al depósito MEDIA (Workers KV). El panel las muestra todas; la
// tienda (src/pages/media/covers) solo la actual de un producto publicado. El depósito y la base no comparten una
// transacción: la portada nueva se guarda primero, la base se actualiza después, y la anterior se
// borra solo cuando la base ya confirmó el cambio.
import { audit } from './auth.ts';
import { randomHex } from './crypto.ts';
import type { Env } from './types.ts';

export const MAX_COVER_BYTES = 2 * 1024 * 1024;
const COVER_PATH = '/media/covers/';
// Solo nombres generados por el panel: un identificador aleatorio y la extensión del tipo detectado
const COVER_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

interface CoverType {
  mime: string;
  extension: string;
  names: string[]; // extensiones de archivo que se aceptan para este tipo
}

const TYPES: Record<string, CoverType> = {
  jpg: { mime: 'image/jpeg', extension: 'jpg', names: ['jpg', 'jpeg'] },
  png: { mime: 'image/png', extension: 'png', names: ['png'] },
  webp: { mime: 'image/webp', extension: 'webp', names: ['webp'] },
};

// Lo que se guarda junto a cada portada en KV: su tamaño, para responder con content-length. El tipo
// no se guarda: siempre sale de la extensión del nombre
export interface CoverMetadata {
  size: number;
}

// El tamaño guardado, solo si es un entero válido; si no, la respuesta va sin content-length
export const coverSize = (metadata: CoverMetadata | null) =>
  Number.isSafeInteger(metadata?.size) && metadata!.size >= 0 ? metadata!.size : null;

// Una portada subida desde el panel, con la forma exacta que genera. Una imagen de la tienda
// (/img/...) u otra ruta no cuenta: hay que subirla
export const isPanelCover = (image: string | null | undefined) => coverKey(image ?? null) !== null;

// El tipo sale de los primeros bytes del archivo, no de su nombre ni de lo que declara el navegador
export function detectCover(bytes: Uint8Array) {
  const starts = (offset: number, values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (starts(0, [0xff, 0xd8, 0xff])) return TYPES.jpg;
  if (starts(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return TYPES.png;
  if (starts(0, [0x52, 0x49, 0x46, 0x46]) && starts(8, [0x57, 0x45, 0x42, 0x50])) return TYPES.webp; // RIFF....WEBP
  return null;
}

export type CoverCheck = { ok: true; type: CoverType; bytes: Uint8Array } | { ok: false; error: string };

export async function checkCover(file: FormDataEntryValue | null | undefined): Promise<CoverCheck> {
  if (!file || typeof file === 'string') return { ok: false, error: 'Elegí una imagen para la portada.' };
  if (file.size === 0) return { ok: false, error: 'El archivo está vacío.' };
  if (file.size > MAX_COVER_BYTES) return { ok: false, error: 'La portada admite hasta 2 MB.' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = detectCover(bytes);
  if (!type) return { ok: false, error: 'La portada tiene que ser una imagen JPEG, PNG o WebP.' };
  // Extensión y tipo declarado tienen que coincidir con el contenido
  const extension = file.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  if (file.type !== type.mime || !type.names.includes(extension)) {
    return { ok: false, error: 'El nombre o el tipo del archivo no coinciden con su contenido.' };
  }
  return { ok: true, type, bytes };
}

// Clave en el depósito de una portada del panel; null para lo que no está en el depósito
export function coverKey(image: string | null) {
  if (!image?.startsWith(COVER_PATH)) return null;
  const name = image.slice(COVER_PATH.length);
  return COVER_NAME.test(name) ? `covers/${name}` : null;
}

// El cambio y su registro van en una misma transacción, y el registro solo se escribe si el cambio
// se aplicó. Devuelve false si el producto cambió en el medio
async function applyCover(env: Env, statement: D1PreparedStatement, actor: string, action: string, id: string) {
  const [result] = await env.DB.batch([
    statement,
    env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) SELECT ?, ?, ?, ? WHERE changes() = 1').bind(randomHex(16), actor, action, id),
  ]);
  return result.meta.changes === 1;
}

// Un archivo que no se pudo borrar queda anotado con su clave, en el registro del Worker y en la
// auditoría, para poder encontrarlo y borrarlo a mano
async function reportOrphan(env: Env, actor: string, id: string, key: string, reason: string, error: unknown) {
  const detail = `${id} ${key}`;
  console.error(`Portada sin borrar (${reason}): ${key}, producto ${id}:`, error instanceof Error ? error.message : String(error));
  try {
    await audit(env, actor, 'portada_sin_borrar', detail);
  } catch (auditError) {
    console.error(`No se pudo anotar en la auditoría la portada sin borrar ${key}:`, auditError instanceof Error ? auditError.message : String(auditError));
  }
}

async function dropPrevious(env: Env, actor: string, id: string, previous: string | null) {
  const key = coverKey(previous);
  if (!key) return; // sin portada, o una imagen de la tienda que no está en el depósito
  try {
    await env.MEDIA.delete(key);
  } catch (error) {
    // La base ya confirmó el cambio: no se revierte
    await reportOrphan(env, actor, id, key, 'portada anterior', error);
  }
}

// Guarda la portada nueva y la deja en el producto si sigue sin archivar y con la portada que se
// leyó. Si la base falla o el producto cambió, borra la nueva y la anterior queda como estaba
export async function replaceCover(env: Env, actor: string, id: string, previous: string | null, type: CoverType, bytes: Uint8Array, name = crypto.randomUUID()) {
  const file = `${name}.${type.extension}`;
  const key = `covers/${file}`;
  await env.MEDIA.put(key, bytes, { metadata: { size: bytes.byteLength } });
  let applied = false;
  let failure: unknown = null;
  try {
    const statement = env.DB.prepare(`UPDATE products SET image = ?, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL AND image IS ?`)
      .bind(`${COVER_PATH}${file}`, id, previous);
    applied = await applyCover(env, statement, actor, 'portada_subida', id);
  } catch (error) {
    failure = error;
  }
  if (!applied) {
    try {
      await env.MEDIA.delete(key);
    } catch (error) {
      await reportOrphan(env, actor, id, key, 'portada nueva sin usar', error);
    }
    if (failure) throw failure;
    return false;
  }
  await dropPrevious(env, actor, id, previous);
  return true;
}

// Quita la portada si el producto sigue sin archivar, sin publicar y con la portada que se leyó
export async function removeCover(env: Env, actor: string, id: string, previous: string) {
  const statement = env.DB.prepare(`UPDATE products SET image = NULL, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL AND status <> 'published' AND image IS ?`)
    .bind(id, previous);
  if (!(await applyCover(env, statement, actor, 'portada_quitada', id))) return false;
  await dropPrevious(env, actor, id, previous);
  return true;
}

// Solo sirve nombres con la forma exacta que genera el panel; el tipo sale de esa extensión
export async function serveCover(env: Env, name: string) {
  if (!COVER_NAME.test(name)) return null;
  const stored = await env.MEDIA.getWithMetadata<CoverMetadata>(`covers/${name}`, { type: 'stream' });
  if (!stored.value) return null;
  const type = TYPES[name.slice(name.lastIndexOf('.') + 1)];
  const headers = new Headers({ 'content-type': type.mime });
  const size = coverSize(stored.metadata);
  if (size !== null) headers.set('content-length', String(size));
  return new Response(stored.value, { headers });
}
