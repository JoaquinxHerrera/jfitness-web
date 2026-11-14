# Roadmap de JFitness Store

Reconstruido el 5 de noviembre de 2026 a partir de `docs/REQUISITOS.md`, `docs/PLAN-ETAPA-1.md`, el historial de Git y las conversaciones en las que se aprobó el plan. Solo incluye lo que quedó acordado. Lo que no quedó registrado se indica como tal.

Todo corre en local. Ninguna etapa se publica sin autorización, y antes de activar un servicio o generar un costo se consulta con el importe concreto (`docs/REQUISITOS.md`, puntos 5, 6 y 13).

## Estados

- **Hecho:** implementado y con commit.
- **En revisión:** implementado, sin commit, esperando aprobación.
- **Pendiente:** acordado, sin empezar.
- **Requiere aprobación:** necesita una decisión, un material o una autorización antes de empezar.

## Etapas

| Etapa | Qué se construye | Necesita servicios | Se aprueba cuando | Estado |
|---|---|---|---|---|
| 1. Base | Primer commit, adaptador de Cloudflare, base de datos local, migrar el contenido y sacar los originales de la carpeta pública | Ninguno | Inicio y Asesorías siguen idénticas | Hecho (`c4c57c8`, `a24d1c7`) |
| 2. Panel de productos | Crear, editar, categorías, portada, PDF, borrador, publicar y despublicar | Ninguno | Cargás un producto completo sin tocar código | Hecho (pasos 1 a 9; aprobada el 11 de noviembre de 2026) |
| 3. Catálogo público | Catálogo, ficha de producto y Recursos en Inicio, desde la base de datos | Ninguno | Aprobás el diseño | En curso (ver paso 9). El ajuste visual fino contra Ipanema queda pendiente de las capturas |
| 4. Compra | Carrito, pedidos, Checkout Pro y avisos de pago (webhooks) en modo prueba | Credenciales de prueba de Mercado Pago y una URL pública temporal | Aprobado, rechazado, pendiente y duplicado funcionan | En curso (ver pasos). El paso 12 requiere aprobación: URL pública |
| 5. Entrega | Enlaces seguros, Mis compras, recuperación y prueba de email | R2, si ya está activo, y email | Sin pago confirmado no hay descarga | Pendiente. Requiere aprobación: servicios |
| 6. Gestión de pedidos | Pedidos, pagos, entregas, reenvío del enlace y bloqueo de acceso | Ninguno | Resolvés un caso real desde el panel | Pendiente |
| 7. Resto del panel | Asesorías, WhatsApp, contenido, clientes y métricas | Ninguno | Editás todo eso sin código | Pendiente |
| 8. Seguridad y salida | Cloudflare Access, respaldos, pruebas y páginas legales; primero una versión privada | Cloudflare activo, con consulta en cada paso | Autorizás publicar | Pendiente. Requiere aprobación: cada servicio y la publicación |

Notas de las etapas:

- **Etapa 1.** El plan de diseño de `docs/PLAN-ETAPA-1.md` usa otra numeración: ahí "Etapa 1" es el diseño página por página. De ese plan están aprobadas Inicio y Asesorías (`c4c57c8`). Catálogo y Producto pasan a la etapa 3. El documento todavía dice "Pendiente de aprobación".
- **Etapa 2.** Según `docs/REQUISITOS.md` (punto 8), el panel prioriza productos y pedidos. Asesorías, contenido, clientes y métricas quedan para la etapa 7.
- **Etapa 3.** Desde el paso 9 existen el catálogo y la ficha, la publicación está habilitada y la tienda sirve las portadas de los publicados. Falta el ajuste visual contra Ipanema, con las capturas.
- **Etapa 5.** Un límite conocido: un PDF se puede copiar una vez descargado. El sistema protege el acceso, no el archivo después de la descarga. Según el punto 11 de los requisitos, los compradores anteriores reciben siempre la última versión.
- **Etapa 8.** Recomendación registrada: aceptar cargar un medio de pago si Cloudflare lo pide en el nivel gratuito, porque R2 y Access son la opción más simple y segura. Se consulta con el costo exacto antes de activar nada.

## Pasos de la etapa 2

| Paso | Qué abarca | Estado |
|---|---|---|
| 1 a 3 | Panel privado con autenticación y protección (sesión, CSRF, origen, bloqueo por intentos, límite de tamaño), dashboard y listado de productos con filtros por estado | Hecho (`03437c5`, `5d1f6dc`) |
| 4 | Crear y editar productos | Hecho (`e2577ef`) |
| 5 | Estados: despublicar, archivar con confirmación, restaurar, y lo que falta para publicar | Hecho (`d61ba87`) |
| 6 | Portadas: subir, reemplazar y quitar | Hecho (`fa139d1`) |
| 7 | PDFs: subir y reemplazar versiones; un publicado no puede quedar sin PDF actual | Hecho (`d2a758f`) |
| 8 | Consolidación de las pruebas y roturas | Hecho (`4c088cf`) |
| 9 | Catálogo, ficha de producto y publicación desde el panel (primer paso de la etapa 3) | Hecho |

- **El orden cambió:** el paso 8 se hizo antes que los pasos 6 y 7, por decisión del 4 de noviembre de 2026, después del commit del paso 5.
- **Pasos 1 a 3:** el historial disponible no registra cómo se repartían entre los pasos 1, 2 y 3. Se agrupan acá según sus dos commits.
- **Paso 7:** aprobado el 10 de noviembre de 2026. PDF de hasta 20 MB, validado por el tamaño declarado antes de leer y por los bytes reales mientras pasa al depósito. Cada subida es una versión nueva que queda como actual; las anteriores se conservan y no se borran. Se descarga solo desde el panel, con sesión. No se ofrece quitar el PDF, así que un publicado nunca queda sin PDF actual. Volver a una versión anterior queda fuera de este paso.
- **Paso 9:** aprobado el 10 de noviembre de 2026. Con los estilos ya aprobados de Inicio y Asesorías, sin esperar las capturas de Ipanema: el ajuste visual fino queda para más adelante. Publicar se habilita cuando no falta nada; la base solo publica si los datos siguen siendo los que se revisaron. La tienda sirve solo la portada actual de un publicado y no tiene ninguna ruta a los PDF. Comprar queda para la etapa 4. Cierra también la etapa 2 cuando cargás y publicás un producto completo sin tocar código. Probado por Joaquín el 11 de noviembre de 2026: creación, publicación, catálogo, Inicio y despublicación funcionan.
- **Pendiente del paso 9, sin bloquear:** la condición de que los datos no cambien entre la revisión y la publicación no tiene una prueba propia; la lista esperada de "Cambio de estado sin registro" se actualizó sin volver a correr esa rotura; compilar la tienda en la copia de roturas escribe la caché de Vite en el `node_modules` real; el Worker de la tienda conserva el depósito de PDFs para la etapa 5; las portadas se sirven sin caché; product-forms, product-status, product-rules y browser tardan más de un tercio de su límite.
- **Pendiente del paso 7, sin bloquear:** el conteo de bytes del cuerpo se prueba solo sin Worker, porque el proxy de Wrangler corta los pedidos con largo falso; el uso real de memoria y CPU en Cloudflare no está medido; del contenido solo se revisa la firma `%PDF-`; la subida necesita JavaScript; las partes product-rules y browser tardan más de un tercio de su límite; las 77 roturas de productos anteriores no se volvieron a correr contra las partes nuevas.
- **Botón de WhatsApp** (`0ff402f`, 11 de noviembre de 2026): botón flotante en todas las páginas públicas, con el mismo enlace que el resto del contacto. Fuera de las etapas.

## Pasos de la etapa 4

| Paso | Qué abarca | Necesita servicios | Estado |
|---|---|---|---|
| 10 | Carrito y pedido pendiente: agregar y quitar, contador en el encabezado, email y registro del pedido sin pago | Ninguno | Hecho |
| 11 | Crear el pago en Mercado Pago y redirigir a Checkout Pro, en modo prueba | Credenciales de prueba de Mercado Pago | Hecho |
| 12 | Empieza por probar los retornos con la URL pública. Avisos de pago: verificarlos con Mercado Pago, marcar aprobado, rechazado o pendiente y no procesar dos veces el mismo | Además, una URL pública temporal | Pendiente. Requiere aprobación |

- **Paso 10:** aprobado el 11 de noviembre de 2026. El carrito es una cookie con los identificadores de los productos, sin precios: en cada carga se cruza con la base y solo quedan los productos a la venta. Cada producto va una sola vez. El email se pide en el carrito, antes de pagar. El pedido queda pendiente, con el nombre y el precio copiados de la base. No se duplica: cada carrito mostrado lleva una clave al azar de la que sale el número de pedido, así que un doble clic, un reenvío o una recarga apuntan al mismo pedido y la base acepta solo el primero. El pedido y sus ítems se guardan en una sola transacción. Astro rechaza los formularios de otro sitio. Los textos fijos quedan en el código hasta la etapa 7. Revisado por Joaquín el 12 de noviembre de 2026: agregar y quitar, contador, totales, pedido con su email, sin duplicados y diseño en celular y computadora funcionan.
- **Paso 11:** aprobado el 12 de noviembre de 2026, con la opción A: sin URL pública temporal, así que Mercado Pago no vuelve solo a la tienda (las direcciones de retorno tienen que ser https); los retornos automáticos se prueban más adelante. "Ir a pagar" registra el pedido y crea la preferencia de Checkout Pro desde el pedido guardado (ítems, precios, email, número de pedido como `external_reference`, vencimiento de 24 horas), con `fetch` y sin SDK. El pedido guarda la preferencia y su dirección de pago (migración `0004`): un reenvío vuelve al mismo pago y, si dos envíos crean una preferencia a la vez, queda la primera. Si Mercado Pago falla o no responde en 10 segundos, el carrito sigue y el reintento usa el mismo pedido. El carrito no se vacía al ir a pagar ni en ningún retorno: se vacía recién cuando el paso 12 verifique el pago desde el servidor. Los retornos (`/compra/exito`, `/compra/pendiente`, `/compra/error`) solo muestran un mensaje y no cambian el pedido. Reintentar después de un rechazo o una cancelación crea un pedido nuevo y deja el anterior pendiente. Un pedido pendiente con `checkout_expires_at` vencido es un pedido abandonado, para gestionar en la etapa 6. El token va en `.dev.vars` y no se lee ni se muestra; la API solo se puede cambiar hacia `127.0.0.1`, para las pruebas. Revisado por Joaquín contra el sandbox de Mercado Pago: `APRO` aprobado, `CONT` en proceso y `OTHE` rechazado; cada intento quedó como un pedido pendiente distinto, con su preferencia y sin pago registrado; el carrito se conservó y `/compra/exito` se ve bien. No hubo vuelta automática a la tienda, como se esperaba sin URL pública.
- **Pendiente del paso 11, sin bloquear:** la prueba de los retornos con una URL pública https (vuelta automática desde Mercado Pago a `/compra/exito`, `/compra/pendiente` y `/compra/error`) queda para el comienzo del paso 12; un comprador que eligió efectivo y vuelve a pagar podría pagar dos pedidos (la pantalla de pendiente lo advierte; se resuelve desde el panel en la etapa 6); en una corrida simultánea puede quedar una preferencia sin usar en Mercado Pago, que vence a las 24 horas.
- **Paso 11, pruebas y credenciales:** la corrida de las 9 roturas del paso al pago (las 8 nuevas y "Pedido duplicado al reenviar") se cortó el 12 de noviembre de 2026 en la copia sin cambios: la parte `store` dio FALLA DE ARRANQUE (el Worker terminó con 0xC0000409 a 1,5 s de iniciarse; Windows no anotó errores; las otras 10 partes pasaron). Se repitió con autorización el 14 de noviembre de 2026: la copia sin cambios pasó (157 pruebas) y las 9 roturas fueron detectadas, cada una con exactamente las pruebas esperadas, sin roturas inválidas. **La falla de arranque 0xC0000409 sigue sin resolverse**: su causa no está identificada, y que no apareciera en esas 10 corridas no la resuelve. Al compilar, el plugin de Cloudflare copia `.dev.vars` a `<salida>/server/` (y por un momento a `server/.prerender/`): las pruebas lo borran apenas termina la compilación, aunque falle, y fallan si queda alguno; la herramienta de roturas no copia credenciales y falla si la copia tiene alguna. Las pruebas no usan el token real: Wrangler arranca con `--env-file`, que hace que no lea `.dev.vars`. La copia en `dist/server/.dev.vars` del proyecto se mantiene: la usa `npm run preview`.
- **Pendiente del paso 10, sin bloquear:** los pedidos que nunca se pagan quedan pendientes (se gestionan en la etapa 6); no hay límite de pedidos por persona (etapa 8); si un precio cambia entre que se ve el carrito y se toca "Ir a pagar", el pedido usa el precio nuevo, que Mercado Pago va a mostrar en el paso 11; el código de acceso del pedido se genera al azar y la etapa 5 define cómo se entrega; vaciar el carrito al registrar el pedido se revisa en el paso 11, cuando un pago rechazado tenga que poder reintentarse.

## Lo que todavía requiere una decisión o un material

- Capturas de Ipanema para diseñar el catálogo y la página de producto (etapa 3).
- Credenciales de prueba de Mercado Pago y una URL pública temporal (etapa 4). La comisión de Mercado Pago no está confirmada.
- Email y R2 para la entrega (etapa 5), con su costo consultado antes.
- Cloudflare activo y Access (etapa 8), con su costo y requisitos consultados antes.
- La autorización para publicar.
