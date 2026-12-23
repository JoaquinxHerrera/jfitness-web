// Roturas de las protecciones de productos, para scripts/test-mutations.mjs (--suite=products).
// Cada una se corre contra todas las partes de productos. Sus listas de pruebas esperadas están en
// scripts/mutations-expected.json, con la clave "products|<nombre>".
// "Editar desarchiva" ya no está: un archivado no se puede editar (409 antes de guardar), así que
// esa rotura no puede producir ningún efecto. Esa protección la cubre "Archivado editable".
const P = 'admin/src/products.ts';
const V = 'admin/src/product-views.ts';
const I = 'admin/src/index.ts';
const DB = 'src/lib/db.ts';
const M = 'admin/src/media.ts';
const F = 'admin/src/files.ts';
const CAT = 'src/lib/catalog.ts';
const COV = 'src/pages/media/covers/[name].ts';
const CART = 'src/lib/cart.ts';
const ORD = 'src/lib/orders.ts';
const PAGE = 'src/pages/carrito.astro';
const ASTRO = 'astro.config.mjs';
const MP = 'src/lib/mercadopago.ts';
const RET = 'src/pages/compra/[resultado].astro';

export const PRODUCT_MUTATIONS = [
  ["Sin sesión obligatoria", I, "if (!session) return unauthenticated(url, method);", "if (!session) return json(200, 'abierto');"],
  ["Sin validar CSRF", I, "if (!(await safeEqual(token, session.csrfToken))) {", "if (false) {"],
  ["Sin validar origen", I, "if (!SAFE_METHODS.has(request.method) && !sameOrigin(request, url)) return json(403, 'Origen no permitido');", ""],
  ["Sin límite de tamaño", I, "if (declared === null ? request.body !== null : !(Number(declared) <= limit)) return json(413, 'Pedido demasiado grande');", ""],
  ["Tramo variable vacío", I, "return parts[index] !== '';", "return true;"],
  ["Rutas en orden inverso", I, "for (const route of routes) {", "for (const route of [...routes].reverse()) {"],
  ["Estado tomado del formulario", P, "'INSERT INTO products (id, slug, name, description, price_cents, category_id, featured) VALUES (?, ?, ?, ?, ?, ?, ?)')\n    .bind(id, values.slug, values.name, values.description || null, price_cents, values.category_id, values.featured ? 1 : 0)", "'INSERT INTO products (id, slug, name, description, price_cents, category_id, featured, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')\n    .bind(id, values.slug, values.name, values.description || null, price_cents, values.category_id, values.featured ? 1 : 0, String(form?.get('status') ?? 'draft'))"],
  ["Editar reinicia el estado", P, "UPDATE products SET slug = ?,", "UPDATE products SET status = 'draft', slug = ?,"],
  ["Editar borra la portada", P, "UPDATE products SET slug = ?,", "UPDATE products SET image = NULL, slug = ?,"],
  ["Editar cambia la moneda", P, "UPDATE products SET slug = ?,", "UPDATE products SET currency = 'USD', slug = ?,"],
  ["Dirección no queda fija", P, "const slugLocked = (product: StoredProduct) => product.status !== 'draft';", "const slugLocked = (product: StoredProduct) => false;"],
  ["Dirección vacía al editar", P, "values.slug = slugLocked(product) ? product.slug : values.slug || slugify(values.name);", "if (slugLocked(product)) values.slug = product.slug;"],
  ["Dirección duplicada aceptada", P, "if (taken && taken.id !== id) errors.push", "if (false) errors.push"],
  ["Dirección choca consigo misma", P, "if (taken && taken.id !== id) errors.push", "if (taken) errors.push"],
  ["Formato de dirección sin validar", P, "values.slug.length > MAX_SLUG || !SLUG.test(values.slug)", "values.slug.length > MAX_SLUG"],
  ["Precio ambiguo aceptado", P, "const PRICE = /^(?:\\d{1,9}|\\d{1,3}(?:\\.\\d{3}){1,2})(?:,\\d{1,2})?$/;", "const PRICE = /^[\\d.,]+$/;"],
  ["Precio cero aceptado", P, "return cents > 0 ? cents : undefined;", "return cents;"],
  ["Categoría sin validar", P, "if (!categories.some((category) => category.id === values.category_id)) errors.push('Elegí una categoría.');", ""],
  ["Nombre sin largo máximo", P, "if (values.name.length > MAX_NAME) errors.push(`El nombre admite hasta ${MAX_NAME} caracteres.`);", ""],
  ["Descripción sin largo máximo", P, "if (values.description.length > MAX_DESCRIPTION) errors.push(`La descripción admite hasta ${MAX_DESCRIPTION} caracteres.`);", ""],
  ["Archivo tratado como texto", P, "return typeof value === 'string' ? value.trim() : '';", "return String(value ?? '').trim();"],
  ["Destacado siempre activo", P, "featured: form?.get('featured') === 'on',", "featured: true,"],
  ["Alta sin auditoría", P, "  await audit(env, session.email, 'producto_creado', id);\n", ""],
  ["Edición sin auditoría", P, "  await audit(env, session.email, 'producto_editado', product.id);\n", ""],
  ["Listado incluye archivados", P, "(filter ? item.state === filter : item.state !== 'archived')", "(filter ? item.state === filter : true)"],
  ["Conteo incluye archivados", P, "FROM products WHERE archived_at IS NULL", "FROM products"],
  ["Nombre sin escapar en el formulario", V, "value=\"${escapeHtml(values.name)}\"", "value=\"${values.name}\""],
  ["Nombre sin escapar en el listado", V, "\">${escapeHtml(product.name)}</a>", "\">${product.name}</a>"],
  ["Descripción sin escapar", V, "${escapeHtml(values.description)}</textarea>", "${values.description}</textarea>"],
  ["Precio sin escapar", V, "value=\"${escapeHtml(values.price)}\"", "value=\"${values.price}\""],
  ["Dirección sin escapar", V, "value=\"${escapeHtml(values.slug)}\"", "value=\"${values.slug}\""],
  ["Portada externa en el listado", V, "image && isPanelCover(image) ?", "image ?"],
  ["Despublicar sin condición de estado", P, " WHERE id = ? AND status = 'published' AND archived_at IS NULL`", " WHERE id = ? AND archived_at IS NULL`"],
  ["Despublicar un archivado", P, " AND status = 'published' AND archived_at IS NULL`", " AND status = 'published'`"],
  ["Archivar no despublica", P, "SET archived_at = datetime('now'), status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END,", "SET archived_at = datetime('now'),"],
  ["Archivar sin condición", P, "END, updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL`", "END, updated_at = datetime('now') WHERE id = ?`"],
  ["Archivar sin confirmación", P, "  if (name === 'archive' && form?.get('confirm') !== 'si') return html(archiveConfirmPage(nonce, session.csrfToken, product), 422);\n", ""],
  ["Restaurar sin condición", P, "WHERE id = ? AND archived_at IS NOT NULL`", "WHERE id = ?`"],
  ["Restaurar no corrige publicado", P, "SET archived_at = NULL, status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END,", "SET archived_at = NULL,"],
  ["Restaurar publica", P, "SET archived_at = NULL, status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END,", "SET archived_at = NULL, status = 'published',"],
  ["Cambio y registro por separado", P, "  const [result] = await env.DB.batch([\n    statement,\n    env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) SELECT ?, ?, ?, ? WHERE changes() = 1').bind(randomHex(16), actor, action, id),\n  ]);\n  return result.meta.changes === 1;", "  const result = await statement.run();\n  if (result.meta.changes === 1) await env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) VALUES (?, ?, ?, ?)').bind(randomHex(16), actor, action, id).run();\n  return result.meta.changes === 1;"],
  ["Registro aunque no cambie nada", P, " SELECT ?, ?, ?, ? WHERE changes() = 1')", " SELECT ?, ?, ?, ?')"],
  ["Cambio de estado sin registro", P, "    env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) SELECT ?, ?, ?, ? WHERE changes() = 1').bind(randomHex(16), actor, action, id),\n", ""],
  // "Publicación habilitada" ya no está: desde el paso 9 publicar es lo esperado. La reemplaza "Publicar incompleto"
  ["Publicar incompleto", P, "  if (missing.length) return showEdit(context, product, { errors: [`Para publicar falta: ${missing.join(', ')}.`], status: 422 });\n", ""],
  ["Publicar sin control de estado", P, "  if (state !== 'draft' && state !== 'unpublished') return showEdit(context, product, { errors: [CONFLICT], status: 409 });\n", ""],
  ["Publicar sin portada", P, "  if (!isPanelCover(product.image)) missing.push('Portada');\n", ""],
  ["Publicar sin descripción", P, "  if (!product.description) missing.push('Descripción');\n", ""],
  ["Publicar con precio cero", P, "product.price_cents === null || product.price_cents <= 0", "product.price_cents === null"],
  ["Publicar sin PDF", P, "  if (!hasFile) missing.push('PDF actual');\n", ""],
  ["Archivado editable", P, "  if (product.archived_at) return showEdit(context, product, { errors: [ARCHIVED], status: 409 });\n", ""],
  ["Archivado con formulario editable", V, "const readOnly = product?.state === 'archived';", "const readOnly = false;"],
  ["Publicado sin precio", P, "  if (product.status === 'published' && price_cents === null) errors.push('Un producto publicado necesita precio.');\n", ""],
  ["Publicado sin descripción", P, "  if (product.status === 'published' && !values.description) errors.push('Un producto publicado necesita descripción.');\n", ""],
  ["Nombre sin escapar en la confirmación", V, "¿Archivar «${escapeHtml(product.name)}»?", "¿Archivar «${product.name}»?"],
  ["Tienda muestra archivados", DB, "  WHERE p.archived_at IS NULL\n", ""],
  ["Archivar despublica un borrador", P, "SET archived_at = datetime('now'), status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END,", "SET archived_at = datetime('now'), status = 'unpublished',"],
  ["Restaurar despublica un borrador", P, "SET archived_at = NULL, status = CASE WHEN status = 'published' THEN 'unpublished' ELSE status END,", "SET archived_at = NULL, status = 'unpublished',"],
  ["Listado sin prioridad del archivado", P, "CASE WHEN p.archived_at IS NOT NULL THEN 'archived' ELSE p.status END AS state", "p.status AS state"],
  ["Estado calculado solo con status", P, "(product.archived_at ? 'archived' : product.status)", "product.status"],
  // Portadas (paso 6)
  ["Tipo sin detectar por contenido", M, "  return null;\n}\n\nexport type CoverCheck", "  return TYPES.png;\n}\n\nexport type CoverCheck"],
  ["SVG aceptado", M, "  if (starts(0, [0xff, 0xd8, 0xff])) return TYPES.jpg;", "  if (starts(0, [0x3c])) return { mime: 'image/svg+xml', extension: 'svg', names: ['svg'] };\n  if (starts(0, [0xff, 0xd8, 0xff])) return TYPES.jpg;"],
  ["Tipo declarado sin comparar", M, "file.type !== type.mime || ", ""],
  ["Extensión sin comparar", M, " || !type.names.includes(extension)", ""],
  ["Portada sin límite de 2 MB", M, "  if (file.size > MAX_COVER_BYTES) return { ok: false, error: 'La portada admite hasta 2 MB.' };\n", ""],
  ["Límite de la ruta sin ampliar", P, "maxBody: MAX_COVER_BYTES + 64 * 1024, ", ""],
  ["Portada de un archivado reemplazable", P, "  if (!product) return notFound();\n  if (product.archived_at) return archivedCover(context, product);\n  const check", "  if (!product) return notFound();\n  const check"],
  ["Portada de un archivado quitable", P, "  if (product.archived_at) return archivedCover(context, product);\n  if (product.status === 'published')", "  if (product.status === 'published')"],
  ["Quitar portada de un publicado", P, "  if (product.status === 'published') return showEdit(context, product, { errors: [COVER_PUBLISHED], status: 409 });\n", ""],
  ["Anterior sin borrar al reemplazar", M, "  await dropPrevious(env, actor, id, previous);\n  return true;\n}\n\n// Quita", "  return true;\n}\n\n// Quita"],
  ["Anterior sin borrar al quitar", M, "  await dropPrevious(env, actor, id, previous);\n  return true;\n}\n\n// Solo sirve", "  return true;\n}\n\n// Solo sirve"],
  ["Anterior borrada aunque falle la base", M, "  if (!applied) {\n    try {", "  if (!applied) {\n    await dropPrevious(env, actor, id, previous);\n    try {"],
  ["Nueva sin borrar si falla la base", M, "    try {\n      await env.MEDIA.delete(key);\n    } catch (error) {\n      await reportOrphan(env, actor, id, key, 'portada nueva sin usar', error);\n    }\n", ""],
  ["Anterior sin borrar queda sin anotar", M, "    await reportOrphan(env, actor, id, key, 'portada anterior', error);\n", ""],
  ["Cambio de portada sin registro", M, "    env.DB.prepare('INSERT INTO admin_audit_log (id, actor, action, detail) SELECT ?, ?, ?, ? WHERE changes() = 1').bind(randomHex(16), actor, action, id),\n", ""],
  ["Cualquier nombre servido", M, "  if (!COVER_NAME.test(name)) return null;\n", ""],
  ["Tipo tomado de lo guardado", M, "'content-type': type.mime", "'content-type': String((stored.metadata as any)?.contentType ?? 'application/octet-stream')"],
  ["Portada de /img/ válida", M, "coverKey(image ?? null) !== null", "Boolean(image)"],
  ["Portada válida solo por prefijo", M, "coverKey(image ?? null) !== null", "Boolean(image?.startsWith('/media/'))"],
  // Condiciones de concurrencia del SQL. Quitar la comparación con la portada leída se hace con OR 1
  // para no cambiar la cantidad de parámetros: si no, la sentencia fallaría por otro motivo
  ["Reemplazo en un archivado según la base", M, "AND archived_at IS NULL AND image IS ?`", "AND image IS ?`"],
  ["Reemplazo sin comparar la portada leída", M, "archived_at IS NULL AND image IS ?`", "archived_at IS NULL AND (image IS ? OR 1)`"],
  ["Quitar de un publicado según la base", M, " AND status <> 'published' AND image IS ?", " AND image IS ?"],
  // PDFs (paso 7)
  ["PDF sin revisar la firma", F, "if (offset < SIGNATURE.length || !SIGNATURE.every((value, index) => start[index] === value)) {", "if (false) {"],
  ["PDF sin revisar el tipo declarado", F, "  if (request.headers.get('content-type') !== PDF_TYPE) return { ok: false, error: PDF_ERRORS.type, status: 422 };\n", ""],
  ["PDF sin revisar la extensión", F, "return /\\.pdf$/i.test(name) ? name : null;", "return name;"],
  ["Nombre de PDF con rutas", F, "\\u007f/\\\\]/.test(name)", "\\u007f]/.test(name)"],
  ["PDF sin límite propio", F, "!Number.isSafeInteger(size) || size > MAX_PDF_BYTES", "!Number.isSafeInteger(size)"],
  ["Límite de la ruta de PDF sin ampliar", P, "maxBody: MAX_PDF_BYTES, ", ""],
  ["Cuerpo de más sin cortar a tiempo", F, "      if (total > upload.size) throw new IncompleteUpload('El cuerpo supera el tamaño declarado');\n", ""],
  ["Cuerpo incompleto aceptado", F, "      if (total !== upload.size) throw new IncompleteUpload('El cuerpo no tiene el tamaño declarado');\n", ""],
  ["PDF de un archivado según la ruta", P, "  if (product.archived_at) return pdfError(ARCHIVED, 409);\n", ""],
  ["PDF de un archivado según la base", F, "FROM products WHERE id = ? AND archived_at IS NULL`", "FROM products WHERE id = ?`"],
  ["Versión anterior eliminada", F, "'UPDATE product_files SET is_current = 0 WHERE product_id = ? AND is_current = 1 AND EXISTS", "'DELETE FROM product_files WHERE product_id = ? AND is_current = 1 AND EXISTS"],
  ["Versión nueva sin marcar actual", F, "      env.DB.prepare('UPDATE product_files SET is_current = 1 WHERE id = ?').bind(name),\n", ""],
  ["Versión siempre 1", F, "COALESCE((SELECT MAX(version) FROM product_files WHERE product_id = products.id), 0) + 1", "1"],
  ["PDF nuevo sin borrar si falla la base", F, "      await env.FILES.delete(key);\n", ""],
  ["PDF sin borrar queda sin anotar", F, "        await audit(env, actor, 'pdf_sin_borrar', `${productId} ${key}`);\n", ""],
  ["Subida de PDF sin registro", F, "FROM product_files WHERE id = ? AND is_current = 1`).bind(randomHex(16), actor, name),", "FROM product_files WHERE 0`).bind(randomHex(16), actor),"],
  ["Descarga de otro producto", F, "WHERE id = ? AND product_id = ?'", "WHERE id = ? AND (product_id = ? OR 1)'"],
  ["Descarga abierta en el navegador", F, "return `attachment; filename=", "return `inline; filename="],
  ["Nombre de PDF sin escapar", V, "<span>${escapeHtml(file.file_name)} ·", "<span>${file.file_name} ·"],
  ["Conexiones a cualquier sitio", I, "frame-ancestors 'none'; connect-src 'self'`", "frame-ancestors 'none'; connect-src *`"],
  // Tienda (paso 9)
  ["Tienda muestra no publicados", CAT, "  product.status === 'published' && Boolean(", "  Boolean("],
  ["Portada de cualquier producto servida", COV, "if (!type || !isPublishedCover(locals.site, name)) return notFound();", "if (!type) return notFound();"],
  ["Tienda lee el depósito de PDFs", COV, "  const stored = await env.MEDIA.getWithMetadata<{ size?: unknown }>(`covers/${name}`, { type: 'stream' });", "  const pdf = await env.FILES.getWithMetadata<{ size?: unknown }>(`products/${name}`, { type: 'stream' });\n  const stored = pdf.value ? pdf : await env.MEDIA.getWithMetadata<{ size?: unknown }>(`covers/${name}`, { type: 'stream' });"],
  // Carrito y pedido pendiente (etapa 4, paso 10)
  ["Carrito acepta no publicados", CART, "new Map(publishedProducts(site).filter(", "new Map(site.products.filter("],
  ["Precio tomado del formulario", PAGE, "products: items, discount });", "products: items.map((product) => ({ ...product, price: Number(form?.get('precio') ?? product.price) })), discount });"],
  ["Pedido sin control de origen", ASTRO, "security: { checkOrigin: true },", "security: { checkOrigin: false },"],
  ["Pedido duplicado al reenviar", PAGE, "const orderId = await orderIdFor(key);", "const orderId = crypto.randomUUID().replaceAll('-', '');"],
  ["Pedido e ítems por separado", ORD, "const [order] = await db.batch(statements);", "const results = [];\n  for (const statement of statements) results.push(await statement.run());\n  const [order] = results;"],
  // Paso al pago con Mercado Pago (etapa 4, paso 11)
  // Desde la etapa A del MVP el retorno vacía el carrito solo con un pago verificado y pagado
  ["Retorno vacía el carrito", RET, "headers.set('cache-control', 'no-store');", "headers.set('cache-control', 'no-store');\nAstro.cookies.delete('jf_cart', { path: '/' });"],
  ["Aprobado tomado del pedido", RET, "const approved = result.valid && result.paymentStatus === 'approved' && result.orderStatus === 'paid';", "const approved = result.orderStatus === 'paid';"],
  ["Preferencia sin número de pedido", MP, "    external_reference: order.id,\n", ""],
  ["Carrito vaciado al ir a pagar", PAGE, "return Astro.redirect(await savePreference(env.DB, id, preference), 303);", "writeCartIds(Astro.cookies, [], secure);\n          return Astro.redirect(await savePreference(env.DB, id, preference), 303);"],
  ["Segunda preferencia guardada", ORD, " AND mp_preference_id IS NULL AND paypal_order_id IS NULL`).bind(preference.id", " AND paypal_order_id IS NULL`).bind(preference.id"],
  ["Preferencia nueva en cada reenvío", PAGE, "      } else if (checkout.mp_checkout_url) {\n        await remember(id);\n        return Astro.redirect(checkout.mp_checkout_url, 303);\n", ""],
  ["Precios de la preferencia tomados del carrito", PAGE, "const preference = await createPreference(config, checkout);", "const preference = await createPreference(config, { ...checkout, items: items.map((product) => ({ product_id: product.id, product_name: product.name, unit_price_cents: Math.round(product.price! * 100) })) });"],
  ["API de Mercado Pago sin restringir", MP, "env.MP_API_BASE && LOCAL_API.test(env.MP_API_BASE) ?", "env.MP_API_BASE ?"],
  ["Dirección de pago sin validar", MP, " || !CHECKOUT_URL.test(data.init_point)", ""],
];

// Roturas de la confirmación de pagos (MVP, etapa A), una por protección crítica. Se corren solo
// contra la parte payments (sin Worker): npm run test:mutations -- --suite=payments
const PAY = 'src/lib/payments.ts';
const RCK = 'src/lib/return-checks.ts';
const MIG = 'migrations/0005_payments.sql';
export const PAYMENT_MUTATIONS = [
  ["Disputa con acceso", PAY, "(${alias}.status = 'approved' OR", "(${alias}.status IN ('approved', 'in_mediation') OR"],
  ["Contracargo con acceso sin restitución", PAY, "\n  AND ${alias}.chargeback_restitution_event_id IS NOT NULL AND ${alias}.status_detail IS ${alias}.chargeback_restitution_detail)))`;", ")))`;"],
  ["Pago no válido cuenta para el acceso", PAY, "`(${alias}.valid = 1 AND (", "`(("],
  ["Sin validar la cuenta", PAY, "CASE WHEN ?12 = 1 THEN '' ELSE 'cuenta ' END", "''"],
  ["Sin validar el importe", PAY, "CASE WHEN o.total_cents = ?5 THEN '' ELSE 'importe ' END", "''"],
  ["Consulta vieja pisa a la nueva", PAY, "WHERE excluded.mp_updated_at >= payments.mp_updated_at", "WHERE true"],
  ["Revisión quita el acceso", PAY, "`(${alias}.valid = 1 AND (", "`(${alias}.valid = 1 AND ${alias}.needs_review = 0 AND ("],
  ["Restitución sin evento válido", MIG, "BEFORE UPDATE ON payments\nWHEN NEW.chargeback_restitution_event_id IS NOT NULL", "BEFORE UPDATE ON payments\nWHEN 0"],
  ["Retorno consulta pedidos inexistentes", RCK, "WHERE EXISTS (SELECT 1 FROM orders WHERE id = ?1)", "WHERE 1"],
  ["Retorno sin límite por pedido", RCK, "AND NOT EXISTS (SELECT 1 FROM return_checks WHERE order_id = ?1 AND checked_at > ?4)", ""],
  ["Retorno sin límite por IP", RCK, "AND (SELECT count(*) FROM return_checks WHERE ip_hash = ?2 AND checked_at > ?5) < ?6", ""],
  ["Retorno sin límite global", RCK, "AND (SELECT count(*) FROM return_checks WHERE checked_at > ?5) < ?7", ""],
];

// Roturas de la reconciliación (MVP, etapa B), una por protección crítica. Se corren solo contra la
// parte reconcile (sin Worker): npm run test:mutations -- --suite=reconcile
const NOT = 'src/lib/notifications.ts';
const REC = 'src/lib/reconcile.ts';
const SCH = 'src/lib/schedule.ts';
export const RECONCILE_MUTATIONS = [
  ["Aviso sin firma aceptado", NOT, "if (!config || !secret || !(await validSignature(", "if (!config || !(true || await validSignature("],
  ["Intento fallido que no suma", NOT, "SET attempts = attempts + 1,", "SET attempts = attempts,"],
  ["Escritura con la reserva de otra corrida", REC, "UPDATE orders SET search_offset = 0, next_check_at = ?3, lease_run = NULL WHERE id = ?1 AND lease_run = ?2", "UPDATE orders SET search_offset = 0, next_check_at = ?3, lease_run = NULL WHERE id = ?1 AND ?2 IS NOT NULL"],
  ["Sin tope de llamadas por unidad", REC, "if (limit - summary.calls < calls + 1) { summary.stopped = 'presupuesto'; return false; }", ""],
  ["Sin hora límite", REC, "if (clock() >= deadline) { summary.stopped = 'hora límite'; return false; }", ""],
  ["Corrida que no libera lo reservado", REC, "await db.batch(RELEASE.map((query) => db.prepare(query).bind(run, iso(clock()))));", ""],
  ["Secuencia de búsqueda sin fin", SCH, "if (order.closedAt !== null && now >= Math.max(order.closedAt, v) + 30 * DAY) return NEVER;", ""],
  ["Pagos sin agendar fuera de la reconciliación", REC, "WHERE next_check_at IS NULL OR next_check_at <= ?3 ORDER BY next_check_at LIMIT ?4", "WHERE next_check_at <= ?3 ORDER BY next_check_at LIMIT ?4"],
];

// Roturas del acceso y las descargas (MVP, etapa C), una por protección crítica.
// access: lógica, sin Worker (npm run test:mutations -- --suite=access).
// downloads: rutas, sobre la tienda compilada (npm run test:mutations -- --suite=downloads).
const ACC = 'src/lib/access.ts';
const DWN = 'src/lib/downloads.ts';
const API = 'src/pages/api/acceso.ts';
const FILE_ROUTE = 'src/pages/descargas/[pedido]/[producto].ts';
export const ACCESS_MUTATIONS = [
  ["Firma sin el pedido", ACC, "hmac(secret, `jf-acceso:v1:${orderId}:${version}`)", "hmac(secret, `jf-acceso:v1:${version}`)"],
  ["Firma sin la versión", ACC, "hmac(secret, `jf-acceso:v1:${orderId}:${version}`)", "hmac(secret, `jf-acceso:v1:${orderId}`)"],
  ["Comparación de firmas con ===", ACC, "for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];", "diff = a === b ? 0 : 1;"],
  ["Cookie aceptada sin recalcular la firma", ACC, "if (version !== undefined && await verifyCredential(secret, entry, version)) valid.push(entry);", "if (version !== undefined) valid.push(entry);"],
  ["Desalojo de la credencial nueva", ACC, "const list = [...valid.filter((entry) => entry.slice(0, 32) !== fresh.slice(0, 32)), fresh];", "const list = [fresh, ...valid.filter((entry) => entry.slice(0, 32) !== fresh.slice(0, 32))];"],
  ["Canje sin límite por IP", ACC, "SELECT ?1, ?2 WHERE (SELECT count(*) FROM access_attempts WHERE ip_hash = ?1 AND attempted_at > ?3) < ?4", "SELECT ?1, ?2 WHERE ?3 IS NOT NULL AND ?4 IS NOT NULL"],
  ["Hash de IP sin etiqueta propia", ACC, "hmacIp(ip, secret, 'jf-acceso-ip:v1')", "hmacIp(ip, secret, 'jf-retorno-ip:v1')"],
  ["Descarga sin exigir un pago vigente", DWN, "const ENTITLED = `o.status = 'paid' AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND ${VIGENTE('p')})`;", "const ENTITLED = `o.status = 'paid'`;"],
  ["Descarga sin exigir el pago", DWN, "const ENTITLED = `o.status = 'paid' AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND ${VIGENTE('p')})`;", "const ENTITLED = `1`;"],
  ["Ítem bloqueado descargable", DWN, "JOIN order_items i ON i.order_id = o.id AND i.product_id = ?2 AND i.blocked = 0", "JOIN order_items i ON i.order_id = o.id AND i.product_id = ?2"],
  ["Clave del depósito tomada de la dirección", DWN, "const body = await files.get(row.r2_key, { type: 'stream' });", "const body = await files.get(`products/${productId}`, { type: 'stream' });"],
];
export const DOWNLOAD_MUTATIONS = [
  ["Canje sin control de origen", API, "if (request.headers.get('origin') !== new URL(request.url).origin) return reject(403);", ""],
  ["Descarga con la credencial de cualquier pedido", FILE_ROUTE, ".find((item) => item.slice(0, 32) === orderId);", ".find(() => true);"],
  ["Descarga sin validar la credencial", FILE_ROUTE, "if (!entry || !(await validCredentials(env.DB, secret, [entry])).length) return notFound();", "if (!entry) return notFound();"],
];

// Roturas del email y de /mis-compras (MVP, etapa D), una por protección crítica, todas sin Worker.
// Registradas con --record y verificadas el 24 de noviembre de 2026: 15 de 15 detectadas, con su lista
// de esperados en mutations-expected.json (docs/MVP-TIENDA.md, sección 12).
// email: núcleo de envío (npm run test:mutations -- --suite=email).
// recovery: /mis-compras (--suite=recovery).
// email-queue: cierre de recuperaciones abandonadas en el Cron (--suite=email-queue).
const EML = 'src/lib/email.ts';
const RCV = 'src/lib/recovery.ts';
const EMQ = 'src/lib/email-queue.ts';
export const EMAIL_MUTATIONS = [
  ["Cierre sin control de la reserva", EML, "WHERE id = ?1 AND lease_id = ?2 AND status = 'enviando'", "WHERE id = ?1 AND (?2 IS NOT NULL) AND status = 'enviando'"],
  ["Envío sin revalidar la versión", EML, "if (rows.some((row) => Number(row.current_version) !== Number(row.sealed_version))) {", "if (false) {"],
  ["Email de acceso sin fecha de corte", EML, "AND datetime(o.paid_at) >= datetime(s.access_emails_since)", ""],
  ["Envío sin clave de idempotencia", EML, "'idempotency-key': sendKey", "'x-otra': sendKey"],
  // Verificada con el texto anterior a D2.2 (?4 en claimSend); la misma condición pasó a CLAIMABLE con ?1
  ["Reserva sin esperar el vencimiento", EML, "(status = 'pendiente' AND next_attempt_at <= ?1)", "(status = 'pendiente')\n  OR (kind = 'acceso' AND status = 'fallido')"],
  ["Envío sin revalidar el derecho a descargar", EML, "if (rows.some((row) => Number(row.entitled) !== 1))", "if (false)"],
];
export const RECOVERY_MUTATIONS = [
  ["Recuperación sin límite por email", RCV, "WHERE (SELECT count(*) FROM recovery_requests WHERE email_hash = ?1 AND requested_at > ?4) < ?6", "WHERE (?6 IS NOT NULL)"],
  ["Recuperación sin límite por IP", RCV, "AND (SELECT count(*) FROM recovery_requests WHERE ip_hash = ?2 AND requested_at > ?4) < ?8", "AND (?8 IS NOT NULL)"],
  ["Enlaces del más antiguo al más reciente", RCV, "ORDER BY o.paid_at DESC, o.created_at DESC, o.id DESC", "ORDER BY o.paid_at ASC, o.created_at ASC, o.id ASC"],
  ["Recuperación con pedidos sin derecho", RCV, "FROM orders o WHERE o.buyer_email = ?2 AND ${ENTITLED}) ranked", "FROM orders o WHERE o.buyer_email = ?2) ranked"],
  ["Recuperación sin tope de 20 enlaces", RCV, "WHERE ranked.position <= ?3 AND", "WHERE (?3 IS NOT NULL) AND"],
  ["Recuperación sin el umbral de 80 envíos", RCV, "AND (created_at > ?7 OR last_attempt_at > ?7)) < ?11", "AND (created_at > ?7 OR last_attempt_at > ?7)) < ?11 + 1000"],
];
export const EMAIL_QUEUE_MUTATIONS = [
  ["Cierre de abandonadas sin plazo", EMQ, "AND created_at <= ?2`).bind(now, iso(at - ABANDONED_RECOVERY_MINUTES * 60_000))", "AND ?2 IS NOT NULL`).bind(now, iso(at - ABANDONED_RECOVERY_MINUTES * 60_000))"],
  ["Cierre de abandonadas sin exigir pendiente", EMQ, "WHERE kind = 'recuperacion' AND status = 'pendiente' AND attempts = 0 AND content_sealed_at IS NOT NULL", "WHERE kind = 'recuperacion' AND status NOT IN ('fallido', 'omitido') AND content_sealed_at IS NOT NULL"],
  ["Sin cierre de abandonadas", EMQ, "WHERE kind = 'recuperacion' AND status = 'pendiente' AND attempts = 0", "WHERE 0 AND kind = 'recuperacion' AND status = 'pendiente' AND attempts = 0"],
];

// Roturas del panel mínimo (MVP, etapa E), una por protección crítica, todas sin Worker.
// admin-access: Cloudflare Access (npm run test:mutations -- --suite=admin-access).
// orders: pedidos, acciones de acceso, restitución, cierre de reenvíos y migración 0009 (--suite=orders).
const ACS = 'admin/src/access.ts';
const IDX = 'admin/src/index.ts';
const ORDR = 'admin/src/orders.ts';
const ODA = 'admin/src/orders-data.ts';
const M09 = 'migrations/0009_email_log_reenvio.sql';
export const ADMIN_ACCESS_MUTATIONS = [
  ["Access sin verificar la firma", ACS, "if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64url(parts[2]), signed))) return deny('firma');", ""],
  ["Access acepta otro algoritmo", ACS, "if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) return deny('algoritmo');", "if (typeof header?.kid !== 'string' || !header.kid) return deny('algoritmo');"],
  ["Access sin verificar el emisor", ACS, "if (claims?.iss !== config.teamDomain) return deny('emisor');", ""],
  ["Access sin verificar la audiencia", ACS, "if (!audience.includes(config.audience)) return deny('audiencia');", ""],
  ["Access sin verificar el vencimiento", ACS, "if (typeof claims?.exp !== 'number' || claims.exp <= seconds) return deny('vencido');", ""],
  ["Access sin verificar nbf", ACS, "if (claims?.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > seconds)) return deny('todavía no vale');", ""],
  ["Access sin verificar el tipo", ACS, "if (claims?.type !== 'app') return deny('tipo');", ""],
  ["Access sin lista de emails", ACS, "if (!email || !config.emails.has(email)) return deny('email no permitido');", "if (!email) return deny('email no permitido');"],
  ["Access sin verificar la dirección", ACS, "if (url.hostname.toLowerCase() !== config.host || hostHeader !== config.host) return deny('dirección');", ""],
  ["Panel acepta un token rechazado", IDX, "if (!verified.ok) {", "if (false) {"],
];
export const ORDERS_MUTATIONS = [
  ["Revocar sin confirmación", ORDR, "      if (!confirmed(form)) return back(params.id, 'confirmar');\n      const version", "      const version"],
  ["Revocación sin auditoría", ORDR, "      await audit(env, session.email, 'acceso_revocado', `${params.id} v${version}`);\n", ""],
  ["Bloqueo de un ítem de otro pedido", ODA, "WHERE id = ?2 AND order_id = ?1 AND blocked <> ?3", "WHERE id = ?2 AND ?1 IS NOT NULL AND blocked <> ?3"],
  ["Reenvío sin exigir derecho a descargar", EML, "WHERE o.id = ?4 AND ${ENTITLED}\n        AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.kind = 'reenvio'", "WHERE o.id = ?4\n        AND NOT EXISTS (SELECT 1 FROM email_log e WHERE e.kind = 'reenvio'"],
  ["Restitución sin confirmación", ORDR, "      if (!confirmed(form)) return back(params.id, 'confirmar');\n      const outcome = await restituteChargeback", "      const outcome = await restituteChargeback"],
  ["Restitución sin cancelar si ya no hay contracargo", ODA, "  if (payment.status !== 'charged_back') return { ok: false, error: 'ya_no_contracargo', status: payment.status };\n", ""],
  ["Restitución sin motivo mínimo", ODA, "reason.length < REASON_MIN || ", ""],
  ["Cron reintenta reenvíos", EMQ, "WHERE kind = 'acceso' AND ${CLAIMABLE}", "WHERE ${CLAIMABLE}"],
  ["Cron sin cierre de reenvíos", EMQ, "WHERE kind = 'reenvio' AND ((status = 'enviando'", "WHERE 0 AND kind = 'reenvio' AND ((status = 'enviando'"],
  ["Reenvío fallido reabrible", M09, "    OR (OLD.status = 'fallido' AND OLD.kind <> 'acceso')", "    OR 0"],
];
