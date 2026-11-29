// PDFs de productos. Se guardan en el depósito privado FILES (Workers KV) y solo el panel los descarga, con sesión.
// Cada subida es una versión nueva que queda como actual; las anteriores se conservan y nunca se
// borran. El archivo no se junta en memoria: el cuerpo del pedido es el PDF tal cual, y pasa por
// partes al depósito. El depósito y la base no comparten una transacción: el PDF se guarda primero
// y la base se actualiza después.
import { audit } from './auth.ts';
import { randomHex } from './crypto.ts';
import type { Env } from './types.ts';

export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const PDF_TYPE = 'application/pdf';
const MAX_FILE_NAME = 200;
const SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

export const PDF_ERRORS = {
  name: 'El archivo tiene que ser un PDF, con extensión .pdf.',
  type: 'El nombre o el tipo del archivo no coinciden con un PDF.',
  empty: 'El archivo está vacío.',
  size: 'El PDF admite hasta 20 MB.',
  content: 'El archivo no es un PDF.',
  incomplete: 'El archivo no llegó completo. Probá de nuevo.',
};

export interface ProductFile {
  id: string;
  version: number;
  file_name: string;
  size_bytes: number;
  is_current: number;
  created_at: string;
}

// Un cuerpo que no tiene el largo declarado: se corta antes de que el depósito guarde nada
export class IncompleteUpload extends Error {}

export type PdfUpload =
  | { ok: true; fileName: string; size: number; head: Uint8Array[]; reader: ReadableStreamDefaultReader<Uint8Array> }
  | { ok: false; error: string; status: number };

// El nombre llega codificado en un encabezado. Solo se guarda para mostrarlo y para la descarga
export function checkFileName(raw: string | null) {
  let name: string;
  try {
    name = decodeURIComponent(raw ?? '').trim();
  } catch {
    return null;
  }
  if (!name || name.length > MAX_FILE_NAME || /[\u0000-\u001f\u007f/\\]/.test(name)) return null;
  return /\.pdf$/i.test(name) ? name : null;
}

// Revisa el pedido antes de guardar nada: nombre, tipo declarado y tamaño declarado sin leer el
// cuerpo, y después solo los primeros bytes, para la firma. Lo leído se devuelve para reenviarlo
export async function readPdf(request: Request): Promise<PdfUpload> {
  const fileName = checkFileName(request.headers.get('x-file-name'));
  if (!fileName) return { ok: false, error: PDF_ERRORS.name, status: 422 };
  if (request.headers.get('content-type') !== PDF_TYPE) return { ok: false, error: PDF_ERRORS.type, status: 422 };
  const size = Number(request.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size > MAX_PDF_BYTES) return { ok: false, error: PDF_ERRORS.size, status: 413 };
  if (size === 0 || !request.body) return { ok: false, error: PDF_ERRORS.empty, status: 422 };
  const reader = request.body.getReader();
  const head: Uint8Array[] = [];
  let read = 0;
  while (read < SIGNATURE.length) {
    const { done, value } = await reader.read();
    if (done) break;
    head.push(value);
    read += value.byteLength;
  }
  const start = new Uint8Array(SIGNATURE.length);
  let offset = 0;
  for (const chunk of head) {
    if (offset >= start.length) break;
    const part = chunk.subarray(0, start.length - offset);
    start.set(part, offset);
    offset += part.byteLength;
  }
  if (offset < SIGNATURE.length || !SIGNATURE.every((value, index) => start[index] === value)) {
    await reader.cancel().catch(() => {});
    return { ok: false, error: PDF_ERRORS.content, status: 422 };
  }
  return { ok: true, fileName, size, head, reader };
}

// Un stream con el largo exacto que exige el depósito. En el Worker es FixedLengthStream, que
// también corta si llegan más o menos bytes; las pruebas sin Worker pasan otro
type Fixed = (length: number) => { readable: ReadableStream; writable: WritableStream };
// @ts-ignore FixedLengthStream existe en el runtime de Workers
const fixedLength: Fixed = (length) => new FixedLengthStream(length);

// Pasa el PDF al depósito por partes: primero lo que ya se leyó para la firma, después el resto.
// Cuenta los bytes mientras pasan: si superan el tamaño declarado, o faltan, corta la subida
export async function storePdf(env: Env, key: string, upload: Extract<PdfUpload, { ok: true }>, fixed: Fixed = fixedLength) {
  const { readable, writable } = fixed(upload.size);
  const writer = writable.getWriter();
  const pump = async () => {
    let total = 0;
    const send = async (chunk: Uint8Array) => {
      total += chunk.byteLength;
      if (total > upload.size) throw new IncompleteUpload('El cuerpo supera el tamaño declarado');
      await writer.write(chunk);
    };
    try {
      for (const chunk of upload.head) await send(chunk);
      for (;;) {
        const { done, value } = await upload.reader.read();
        if (done) break;
        await send(value);
      }
      if (total !== upload.size) throw new IncompleteUpload('El cuerpo no tiene el tamaño declarado');
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => {});
      await upload.reader.cancel().catch(() => {});
      throw error;
    }
  };
  // KV recibe el stream de largo fijo; el tipo no se guarda: la descarga siempre responde como PDF
  const [stored, pumped] = await Promise.allSettled([env.FILES.put(key, readable), pump()]);
  // Si el cuerpo falló, ese es el motivo, aunque el depósito también haya rechazado la subida
  if (pumped.status === 'rejected') throw pumped.reason;
  if (stored.status === 'rejected') throw stored.reason;
}

// Guarda la versión nueva y la deja como actual si el producto sigue sin archivar. La versión se
// calcula dentro de la transacción, así dos subidas a la vez no chocan. Las anteriores quedan en el
// historial. Si la base falla o el producto se archivó en el medio, borra el archivo nuevo, que
// nadie usa. Devuelve false si no se aplicó
export async function addVersion(env: Env, actor: string, productId: string, fileName: string, size: number, write: (key: string) => Promise<void>, name: string = crypto.randomUUID()) {
  const key = `products/${name}.pdf`;
  await write(key);
  let applied = false;
  let failure: unknown = null;
  try {
    const [inserted] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO product_files (id, product_id, version, r2_key, file_name, size_bytes, is_current)
        SELECT ?, id, COALESCE((SELECT MAX(version) FROM product_files WHERE product_id = products.id), 0) + 1, ?, ?, ?, 0
        FROM products WHERE id = ? AND archived_at IS NULL`).bind(name, key, fileName, size, productId),
      env.DB.prepare('UPDATE product_files SET is_current = 0 WHERE product_id = ? AND is_current = 1 AND EXISTS (SELECT 1 FROM product_files WHERE id = ?)').bind(productId, name),
      env.DB.prepare('UPDATE product_files SET is_current = 1 WHERE id = ?').bind(name),
      env.DB.prepare(`UPDATE products SET updated_at = datetime('now') WHERE id = ? AND EXISTS (SELECT 1 FROM product_files WHERE id = ?)`).bind(productId, name),
      // El registro dice qué versión y qué archivo, y solo se escribe si la versión quedó como actual
      env.DB.prepare(`INSERT INTO admin_audit_log (id, actor, action, detail)
        SELECT ?, ?, 'pdf_subido', product_id || ' v' || version || ' ' || r2_key FROM product_files WHERE id = ? AND is_current = 1`).bind(randomHex(16), actor, name),
    ]);
    applied = inserted.meta.changes === 1;
  } catch (error) {
    failure = error;
  }
  if (!applied) {
    try {
      await env.FILES.delete(key);
    } catch (error) {
      console.error(`PDF sin borrar (sin usar): ${key}, producto ${productId}:`, error instanceof Error ? error.message : String(error));
      try {
        await audit(env, actor, 'pdf_sin_borrar', `${productId} ${key}`);
      } catch (auditError) {
        console.error(`No se pudo anotar en la auditoría el PDF sin borrar ${key}:`, auditError instanceof Error ? auditError.message : String(auditError));
      }
    }
    if (failure) throw failure;
    return false;
  }
  return true;
}

export const listFiles = async (env: Env, productId: string) =>
  (await env.DB.prepare('SELECT id, version, file_name, size_bytes, is_current, created_at FROM product_files WHERE product_id = ? ORDER BY version DESC')
    .bind(productId).all<ProductFile>()).results;

// Nombre para el encabezado de descarga: una versión ASCII y la original codificada
function attachment(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// Descarga una versión de un producto. La clave del depósito sale de la base, nunca de la dirección.
// El tamaño es el que se verificó al subirlo (size_bytes); KV entrega el contenido por partes
export async function downloadPdf(env: Env, productId: string, fileId: string) {
  const file = await env.DB.prepare('SELECT r2_key, file_name, size_bytes FROM product_files WHERE id = ? AND product_id = ?').bind(fileId, productId)
    .first<{ r2_key: string; file_name: string; size_bytes: number }>();
  if (!file) return null;
  const body = await env.FILES.get(file.r2_key, { type: 'stream' });
  if (!body) return null;
  return new Response(body, {
    headers: { 'content-type': PDF_TYPE, 'content-length': String(file.size_bytes), 'content-disposition': attachment(file.file_name) },
  });
}
