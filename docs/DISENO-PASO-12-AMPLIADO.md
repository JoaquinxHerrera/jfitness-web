# Diseño del paso 12: confirmación de pagos con Mercado Pago (ampliado, pospuesto)

> **Pospuesto el 14 de noviembre de 2026.** Joaquín decidió priorizar la publicación con un alcance mínimo: el MVP vigente está en [docs/MVP-TIENDA.md](MVP-TIENDA.md) y **reemplaza a este diseño** para el lanzamiento. Este documento se conserva como referencia para después del lanzamiento: lo que el MVP pospone (sesión de pago, huella, cierre de preferencias, incidencias, validación manual, política de acceso completa) está diseñado acá.
>
> Queda como estaba en la revisión del 14 de noviembre. **No incluye** la última lista de ajustes que se estaba revisando (31 puntos: estrategia de migración sin renombrar, historiales que solo se agregan, `correccion_manual`, merchant orders, devoluciones como observaciones, conversión de `cancelled`, entre otros). Lo que aplica al MVP y las verificaciones de ese día sobre copias de la base y en el sandbox están en el MVP (sección 11).

Aprobado por Joaquín el 14 de noviembre de 2026 como diseño del paso 12, antes de la decisión de reducir el alcance. Es un documento de diseño: **nada de lo que describe está implementado todavía**, salvo lo indicado en el subpaso 12.1. Cada subpaso se implementa recién con su propia aprobación (ver [Subpasos](#16-subpasos-y-alcance)).

Todo corre en local y en modo prueba. Ninguna parte de este diseño publica la tienda ni activa servicios pagos.

## Índice

1. [Objetivo y regla central](#1-objetivo-y-regla-central)
2. [Decisiones aprobadas](#2-decisiones-aprobadas)
3. [Evidencia y nivel de certeza](#3-evidencia-y-nivel-de-certeza)
4. [Sesión de pago, huella y reutilización de pedidos](#4-sesión-de-pago-huella-y-reutilización-de-pedidos)
5. [Verificación antes de crear un checkout](#5-verificación-antes-de-crear-un-checkout)
6. [Cierre de preferencias y medios de pago](#6-cierre-de-preferencias-y-medios-de-pago)
7. [Confirmación de pagos](#7-confirmación-de-pagos)
8. [Avisos, bandeja y reconciliación](#8-avisos-bandeja-y-reconciliación)
9. [Barrido de pagos por fecha](#9-barrido-de-pagos-por-fecha)
10. [Estados](#10-estados)
11. [Incidencias, duplicados y devoluciones](#11-incidencias-duplicados-y-devoluciones)
12. [Vaciado del carrito](#12-vaciado-del-carrito)
13. [Política de acceso y decisiones manuales](#13-política-de-acceso-y-decisiones-manuales)
14. [Modelo de datos](#14-modelo-de-datos)
15. [Seguridad, privacidad y concurrencia](#15-seguridad-privacidad-y-concurrencia)
16. [Subpasos y alcance](#16-subpasos-y-alcance)
17. [Pruebas previstas](#17-pruebas-previstas)
18. [Riesgos residuales y limitaciones](#18-riesgos-residuales-y-limitaciones)
19. [Comprobaciones pendientes antes de implementar](#19-comprobaciones-pendientes-antes-de-implementar)
20. [Fuentes](#20-fuentes)

## 1. Objetivo y regla central

El paso 12 confirma los pagos desde el servidor, consultándolos a Mercado Pago, y mantiene la base de la tienda en línea con lo que Mercado Pago informa.

**Regla central.** Ni el aviso de Mercado Pago ni la vuelta del comprador se creen: solo aportan un número de pago. El estado de un pago se obtiene siempre con `GET /v1/payments/{id}` y nuestro token, y pasa por una única función de confirmación con validación completa.

**Regla de creación de checkouts (opción B).** No se crea otro pedido ni otra preferencia mientras haya, para algún producto del carrito:

- un pago observado en curso,
- una verificación que falló o fue ambigua,
- o un cierre de preferencia sin confirmar.

La ausencia de pagos visibles después de un cierre confirmado se acepta como **riesgo residual documentado**: no se puede demostrar que no exista un pago que todavía no aparece en las búsquedas (ver [3](#3-evidencia-y-nivel-de-certeza) y [18](#18-riesgos-residuales-y-limitaciones)). Ese riesgo se cubre con avisos, barrido, registro de incidencias y reembolso manual.

**Ningún pedido se declara resuelto solo por el paso del tiempo y una búsqueda vacía.**

## 2. Decisiones aprobadas

1. El carrito sigue sin cantidades: una unidad por producto (paso 10).
2. Sesión de pago del lado del servidor (`jf_sesion` + tabla `checkout_sessions`), en lugar de una lista de claves en una cookie. La cookie vence a los 30 días **sin actividad**: se renueva en cada visita al carrito.
3. Huella del carrito en el formulario de pago: si lo que se ve no coincide con el carrito real, 409 y no se crea nada.
4. Reutilización del pedido de la generación actual cuando coincide en todo y no tiene pagos.
5. Email normalizado (espacios, NFC, minúsculas, sin reglas por proveedor). El email nunca bloquea ni cambia la respuesta: solo sirve para detectar compras repetidas después del pago.
6. Verificación de pagos anteriores antes de cada checkout. Si Mercado Pago no responde o la respuesta es ambigua: 503 con "Reintentar", sin pedido ni preferencia.
7. La búsqueda de pagos solo aporta números de pago; el estado sale de `getPayment` y de la validación completa.
8. Cierre de las preferencias anteriores de la sesión con `expiration_date_to`, confirmado con GET.
9. Pagos en efectivo excluidos en esta etapa (`ticket` y `atm`).
10. Opción B: riesgo residual documentado, sin resolver pedidos por tiempo.
11. Reconciliación por tres caminos: aviso, bandeja de avisos y barrido de todos los pagos de la cuenta.
12. El reconciliador corre en un Worker aparte (`reconciler/`), sin rutas públicas.
13. Barrido por ventanas de segundos que comparten el segundo del borde, con criterio de ventana completa y marca contigua.
14. Estado del pedido calculado a partir de todos sus pagos, separado de las incidencias financieras.
15. Validación por `collector_id` (cuenta del token), no por `live_mode`.
16. Política de acceso calculada a partir de pagos, incidencias y decisiones manuales; se implementa en la etapa 5.
17. Con al menos un pago vigente y validado, el acceso se mantiene aunque otro pago del pedido esté en disputa o con contracargo; la incidencia queda abierta y se puede suspender a mano.
18. Decisiones manuales de acceso con responsable, fecha y motivo, sin modificar el estado financiero.
19. Detección de compras repetidas entre pedidos distintos: se registran para revisión, no se bloquean ni se fusionan.
20. Verificación activa de pedidos "cerrados, sin pagos observados" durante 7 días: **decisión operativa**, sin fundamento técnico.
21. Sin límite de cantidad de pedidos por sesión. La verificación tiene concurrencia y tiempo configurables (inicialmente 6 consultas simultáneas y 10 s); si se agota el tiempo, 503 sin pedido ni preferencia, conservando los resultados definitivos ya obtenidos. Con más de 20 pedidos relevantes se registra una alerta, sin bloquear.
22. La cancelación administrativa de un pedido queda fuera de `orders.status`, en columnas aparte, y está bloqueada si el pedido tiene pagos vigentes o en disputa. Un pago posterior se procesa normalmente y abre `pago_en_pedido_cancelado`.
23. El último estado validado de cada pago (`order_payments`) está separado de las observaciones recibidas (`payment_events`). Una observación inconsistente nunca sobrescribe el estado validado: queda registrada con sus datos, fecha, origen y errores.
24. `payment_events` se conserva y se amplía como historial de observaciones (no se reemplaza su estructura). `payment_anomalies` no se crea.
25. La validación manual de un pago registra responsable, fecha, motivo y controles realizados, y solo acepta las diferencias revisadas: no vuelve válida cualquier observación posterior.
26. La limpieza de sesiones nunca elimina pedidos, pagos ni historial.

## 3. Evidencia y nivel de certeza

Pruebas hechas el 14 de noviembre de 2026 contra el sandbox de Mercado Pago, con la cuenta vendedora de prueba (`test_user`, MLA) y la compradora de prueba, sobre preferencias de 100 ARS creadas fuera de la tienda. Los scripts y registros quedaron fuera del proyecto, sin credenciales.

| Afirmación | Nivel |
|---|---|
| La API cancela pagos `pending`, `in_process` y `authorized` (`PUT /v1/payments/{id}`); error 2018 si no se puede | Documentado |
| La búsqueda por `external_reference` devuelve los pagos de la preferencia correspondiente | Observado (todas las pruebas de cierre) |
| `GET /users/me` con el token devuelve la cuenta vendedora de prueba (`test_user`, MLA), dueña de las preferencias (`collector_id`) | Observado |
| Un ticket pagado después de su vencimiento se devuelve al pagador | Documentado, sin detalle de plazos |
| Los avisos se reintentan durante días hasta recibir 200 o 201, con 22 s de espera | Documentado |
| La búsqueda de pagos cubre los últimos 12 meses y no acepta intervalos de 365 días o más (error 9062) | Documentado |
| `offset` de 10.000 o más devuelve 400 (error 9052) | Observado |
| La búsqueda trabaja por segundos: descarta milisegundos y los dos extremos son inclusivos | Observado |
| `sort=id` y `sort=date_last_updated` con `criteria=asc/desc` respetan el orden; un `sort` inválido da 400 (error 9050) | Observado (9 pagos de 12 dígitos: no distingue orden numérico de alfabético) |
| El máximo real de `limit` | **No verificado**: la cuenta tenía 9 pagos; `limit` 51 y 100 no dieron error |
| Una preferencia cerrada con `expiration_date_to` en el pasado no acepta pagos nuevos, con tarjeta ni en efectivo, ni en pestañas abiertas antes del cierre; abierta de nuevo muestra "Estuvo disponible hasta…" | Observado (6 casos) |
| `date_of_expiration` en el pasado da 400; recién acepta unos 2 minutos hacia adelante | Observado |
| Un pago creado segundos antes del cierre sigue su curso (tarjeta `in_process`, ticket `pending`) | Observado (2 casos) |
| Un ticket emitido no acorta su vencimiento al cerrar la preferencia, y puede durar más de lo pedido (pedido 24 h, aplicado unos 2,5 días) | Observado (1 caso) |
| Un pago aparece en la búsqueda unos 5 segundos después de creado | Observado (1 caso) |
| Merchant orders se crean en el mismo instante que el pago: no informan antes que la búsqueda | Observado |
| `live_mode` vale `true` en pagos entre cuentas de prueba | Observado |
| Excluir `ticket` y `atm` quita Pago Fácil y Rapipago y mantiene dinero en cuenta, tarjetas guardadas y tarjeta nueva (crédito, débito, prepaga) | Observado. `atm` no existe en Argentina y se acepta igual |
| Los pagos `CONT` del paso 11 siguen `in_process` más de un día después | Observado en sandbox |
| Un ticket vencido pasa solo a `cancelled` | **No verificado** (el ticket de prueba vence el 16/11) |
| Un tiempo máximo para que un pago aparezca en la búsqueda | **No hay garantía publicada** |
| Cada invocación de un Worker puede tener hasta 6 conexiones salientes esperando encabezados de respuesta al mismo tiempo | Documentado por Cloudflare (límites de Workers, cambio del 9 de abril de 2026) |
| Una forma fiable de demostrar que una preferencia cerrada no tiene pagos todavía no visibles | **No existe** con las herramientas de la API |

**Subpaso 12.1 (hecho, sin cambios de código).** El 14 de noviembre de 2026, con un túnel rápido de `cloudflared` y `PUBLIC_SITE_URL` temporal: `APRO` volvió solo a `/compra/exito`; `CONT` y `OTHE` volvieron con "Volver al sitio" a `/compra/pendiente` y `/compra/error`; la base y el carrito no cambiaron. El túnel apuntaba solo al puerto de la tienda y las rutas del panel (`/login`, `/admin`, `/api/products`, `/productos/nueva`) daban 404; el panel no estaba corriendo. `npm run dev` no sirve detrás del túnel (Vite rechaza el nombre): se usa la tienda compilada con `wrangler dev --config dist/server/wrangler.json`. El túnel por QUIC se cortó una vez; por HTTP/2 funcionó. Por el túnel las cookies salen sin `Secure` porque el Worker ve `http`; en producción el Worker recibe https.

**Pedido extra durante 12.1.** En la pestaña del pago aprobado se registró una carga de `/carrito` (13:19:19) y un envío de "Ir a pagar" 3,4 s después, con el email restaurado por el navegador, que crearon un pedido nuevo (`2e21cb27…`). Joaquín no volvió al carrito: solo inició sesión en Mercado Pago. La evidencia es compatible con una navegación hacia atrás seguida de un envío desde la propia página de la tienda (sin 403, sin pedir la portada); qué provocó el envío no se pudo determinar porque el historial del navegador se borró. Este diseño cubre el caso con la sesión de pago, la huella y la reutilización del pedido.

## 4. Sesión de pago, huella y reutilización de pedidos

### Sesión de pago

- Cookie `jf_sesion`: identificador al azar de 32 bytes, HttpOnly, SameSite=Lax, Secure en producción. Reemplaza a cualquier lista de claves en cookie.
- **Vencimiento por inactividad, no absoluto:** la cookie dura 30 días desde la última visita al carrito; cada visita (mostrar el carrito, agregar, quitar o pagar) la renueva por otros 30 días y actualiza `last_seen_at`. El servidor tampoco acepta una sesión con `last_seen_at` de más de 30 días: crea una nueva. Los 30 días coinciden con la cookie del carrito (`jf_cart`) y cubren los 7 días de verificación activa.
- Tabla `checkout_sessions`: `id_hash` (sha256 del identificador; el identificador no se guarda), `generation`, `created_at`, `last_seen_at`.
- La cookie no contiene datos personales. Con ella, como mucho, se reutiliza el pedido pendiente actual escribiendo el mismo email, se recibe el aviso genérico de pago en curso o se descuentan productos del propio carrito; nunca se ven datos de otros pedidos. Es una cookie propia y funcional; se menciona en las páginas legales (etapa 8).
- **Si la cookie se borra o vence y se crea otra sesión mientras la anterior tiene pedidos sin resolver:** los pedidos anteriores siguen en la base, con su `session_hash`, y no se pueden relacionar con la sesión nueva (no hay identidad del comprador). No se verifican antes de los checkouts de la sesión nueva (riesgo residual 2), pero sus pagos se siguen aplicando por avisos y barrido, y un cobro repetido se registra como `posible_compra_repetida` por email o por pagador.
- **Limpieza (etapa 8):** solo se borran filas de `checkout_sessions` sin pedidos sin resolver y con más de 30 días sin actividad. `orders.session_hash` no es una clave foránea: los pedidos conservan el valor para auditoría. La limpieza nunca borra pedidos, pagos, devoluciones, incidencias ni historial.
- Número de pedido: `sha256('pedido:' + identificador + ':' + generation)`, recortado como hoy. El mismo envío o un doble clic dan el mismo pedido.
- Cambiar de pedido es avanzar la generación con `UPDATE … WHERE generation = ?`: si dos solicitudes lo intentan a la vez, avanza una sola vez.
- Solo se puede reutilizar el pedido de la **generación actual**. Los anteriores se verifican (sección 5) y se usan para vaciar el carrito (sección 12), pero nunca se reutilizan.
- Al pagar manda la sesión de la cookie; la clave del formulario del diseño anterior desaparece. Si dos cargas simultáneas crean dos sesiones, queda la última cookie y los dos envíos la usan.

### Huella del carrito

El formulario de "Ir a pagar" lleva el campo oculto `huella`:

```
huella = sha256( moneda | id_producto:1:precio_en_centavos | … )   (productos ordenados por id)
```

La cantidad es siempre 1 (el modelo lo garantiza en la cookie, en los formularios, en `order_items` con `UNIQUE (order_id, product_id)` y en la preferencia con `quantity: 1`); figura en la huella para que un cambio futuro del modelo no reutilice huellas viejas.

Al pagar, el servidor calcula la huella del carrito real (productos a la venta, precios de la base). Si no coincide con la del formulario: **409**, sin pedido, sin preferencia y sin redirección, con el carrito actual y el aviso "Tu carrito cambió (en otra pestaña o por un cambio de precio). Revisalo y volvé a tocar Ir a pagar." Así lo cobrado coincide siempre con lo que se vio: carrito visto = huella = pedido = preferencia.

### Reutilización

El pedido de la generación actual se reutiliza (se redirige a su checkout) solo si se cumple todo:

| Condición | Si no se cumple |
|---|---|
| Existe y está `pending` | Generación nueva |
| Le quedan al menos 30 minutos antes de vencer | Generación nueva |
| Sus ítems y precios son exactamente la huella | 409 |
| No tiene pagos registrados en `order_payments` | Ver sección 5 |
| Mercado Pago confirma que no tiene pagos (búsqueda + `getPayment`) | Ver sección 5 |
| El email normalizado coincide | 409 "Revisá los datos y volvé a tocar Ir a pagar" y generación nueva; el siguiente envío crea el pedido |

Con un pago anterior rechazado o cancelado se crea un pedido nuevo (se mantiene la decisión del paso 11).

### Email

- Normalización: se quitan espacios del principio y del final, Unicode en forma NFC y minúsculas. Se rechaza con 422 si tiene espacios en el medio, no tiene arroba o dominio, o supera 254 caracteres.
- No se aplican reglas por proveedor (`juan+1@gmail.com` y `juan@gmail.com` son distintos).
- El email no se completa solo en el formulario y no se reescribe en un pedido existente.
- Una coincidencia solo por email nunca bloquea ni cambia la respuesta. Se usa después del pago para detectar compras repetidas (sección 11).
- Ninguna respuesta muestra el email, número, monto, fecha ni dirección de pago de otro pedido, ni el email anterior del propio comprador.

## 5. Verificación antes de crear un checkout

En cada "Ir a pagar", antes de reutilizar o crear un pedido:

1. Se verifica la huella (409 si no coincide).
2. Se reúnen los pedidos **relevantes** de la sesión: sin resolver y con algún producto en común con el carrito. Entre ellos:
   - los que tienen un pago observado en curso, sin límite de tiempo;
   - los "cerrados, sin pagos observados" cerrados hace 7 días o menos (decisión operativa; ver sección 10);
   - los que siguen abiertos o "cerrando".
3. Para cada uno, en paralelo: búsqueda por `external_reference`, `getPayment` de cada pago encontrado y función de confirmación. Cada resultado definitivo se guarda apenas se obtiene.
4. Resultado:

| Resultado | Qué pasa |
|---|---|
| Pago aprobado y válido | Se aplica; aviso "Este pedido ya está pago"; sin checkout |
| Pago en curso (`pending`, `in_process`, `authorized`, `in_mediation`) | Bloqueo de todo el checkout, con aviso genérico; sin pedido parcial |
| Anomalía (monto, moneda, cuenta) | Bloqueo de los productos en común hasta la revisión manual |
| Mercado Pago no responde, respuesta ambigua o tiempo agotado | **503** "No pudimos verificar un pago anterior. Probá de nuevo en unos minutos.", con "Reintentar"; sin pedido ni preferencia |
| Solo pagos `rejected` o `cancelled`, o ninguno | Sigue el flujo |

Una respuesta es ambigua si: no es 200, falta la lista o `paging.total`, el total supera los resultados recibidos, un resultado trae otro `external_reference`, `getPayment` falla para algún pago encontrado o algún pago no pasa la validación.

5. Si no se reutiliza: se cierran las preferencias abiertas de los pedidos relevantes (sección 6), se avanza la generación, se crea el pedido y su preferencia. Si un cierre no se confirma: 503 y no se crea nada.

**Sin límite de cantidad.** No hay un máximo de pedidos relevantes por sesión: un límite fijo podía bloquear hasta 7 días a un comprador que va y vuelve de Mercado Pago cambiando el carrito.

**Concurrencia y tiempo, configurables:**

| Parámetro | Valor inicial | Rango permitido | Por qué |
|---|---|---|---|
| Consultas simultáneas | 6 | 1 a 6 | Cloudflare documenta hasta 6 conexiones salientes esperando respuesta por invocación; más no acelera y además no se conocen los límites de uso de la API de Mercado Pago |
| Tiempo por consulta | 4 s | 2 a 8 s | Deja lugar para al menos dos rondas dentro del tiempo total |
| Tiempo total | 10 s | 3 a 20 s | Es lo que espera el comprador después de tocar "Ir a pagar". Con la demora observada (unos 220 ms por búsqueda) alcanza para más de 200 pedidos; en el peor caso (todas las consultas a 4 s), para unos 12 |

Son valores operativos, no garantías: se ajustan con variables de configuración del Worker, validadas al iniciar (fuera de rango, se usa el valor inicial y se registra).

**Si se agota el tiempo:** 503 con "Reintentar", **sin pedido ni preferencia nuevos**. Los resultados definitivos ya obtenidos quedan guardados, así cada reintento consulta menos. Si Mercado Pago está lento de forma sostenida, una sesión con muchos pedidos puede recibir 503 hasta que la API se normalice (es la regla: sin verificación no hay checkout).

**Alerta sin bloqueo:** con más de 20 pedidos relevantes en una sesión se registra una alerta operativa, visible en el script de consola y después en el panel; la compra sigue su curso normal.

## 6. Cierre de preferencias y medios de pago

- **Cierre:** `PUT /checkout/preferences/{id}` con `expires: true` y `expiration_date_to` en el pasado. Después, GET de la preferencia: solo se considera cerrada si la fecha guardada ya pasó. Si el PUT falla o el GET no lo confirma: `checkout_state = 'cerrando'`, 503 al comprador y el reconciliador reintenta.
- `date_of_expiration` no se usa para cerrar.
- **Medios de pago:** toda preferencia lleva `payment_methods.excluded_payment_types: [{ id: 'ticket' }, { id: 'atm' }]`. Quedan dinero en cuenta y tarjetas (crédito, débito, prepaga). El efectivo puede reabrirse más adelante con un diseño propio para tickets.
- **Avisos:** la preferencia lleva `notification_url = PUBLIC_SITE_URL + '/api/mercadopago/aviso'` (12.3).

## 7. Confirmación de pagos

Una sola función, usada por el aviso, la bandeja, el barrido, la verificación previa y el retorno del comprador:

1. `getPayment(id)` con nuestro token (10 s). Error o respuesta inválida: no se cambia nada y quien llamó decide (500 en el aviso, 503 en el checkout, ventana incompleta en el barrido).
2. Validación completa:
   - `collector_id` igual a la cuenta del token (`GET /users/me`, guardada al iniciar). Reemplaza el control de `live_mode`, que no distingue cuentas de prueba.
   - `external_reference` corresponde a un pedido existente.
   - `transaction_amount` igual a `total_cents / 100` y `currency_id` igual a la moneda del pedido, salvo las diferencias aceptadas en una validación manual (ver abajo).
   - Para `refunded` y `charged_back`, que el pago tenga `date_approved`.
   - Si el pago ya tiene un estado validado: que la observación sea coherente con él (mismo pedido, misma cuenta, mismo importe original).
3. Resultado, en **un solo batch** de D1:

| Resultado | `order_payments` (último estado validado) | `payment_events` (observaciones) | Otros efectos |
|---|---|---|---|
| Válida y más nueva que la guardada | Se actualiza (`… WHERE excluded.mp_updated_at >= order_payments.mp_updated_at`) | Evento `aplicada` | Devoluciones, estado del pedido e incidencias |
| Válida, igual a la guardada | Sin cambios | Sin evento (el aviso, si lo hubo, queda en la bandeja) | — |
| Válida pero más vieja que la guardada | Sin cambios | Evento `desactualizada` | — |
| No pasa la validación (pago sin estado validado) | **No se crea** | Evento `rechazada_validacion` con los datos y los errores | Incidencia `anomalia` |
| Incoherente con un estado ya validado | **Sin cambios: el estado validado se conserva** | Evento `inconsistente_con_validado` con los datos y los errores | Incidencia `anomalia` |
| `external_reference` desconocido (huérfano) | No se crea | Evento `rechazada_validacion` con `order_id` vacío | Incidencia `anomalia` sin pedido |

Si el batch falla (error de la base), no queda nada a medias; se registra, fuera de ese batch, un evento `error_aplicacion` cuando es posible, y la bandeja o el barrido reintentan.

**Solo los pagos de `order_payments` cuentan** para el estado del pedido, los duplicados y el acceso. Una observación rechazada o incoherente nunca los afecta.

**Pagos huérfanos.** Se identifican por `payment_events.order_id` vacío y una incidencia `anomalia` abierta sin pedido. El panel (etapa 6) los lista con un índice parcial (`WHERE order_id IS NULL`), agrupados por número de pago, con su última observación y sus errores. Hasta entonces los muestra el script de consola.

**Validación manual** (panel, etapa 6):
- Se hace sobre **una observación concreta** (un evento): se registra un evento `validacion_manual` con responsable, fecha, motivo y **controles realizados** (por ejemplo: comprobante revisado, importe, cuenta, referencia, contacto con el comprador).
- Crea o corrige el estado validado en `order_payments` con `validation = 'manual'` y `validation_exceptions`: **solo las diferencias revisadas y sus valores exactos** (por ejemplo, un importe aceptado de X).
- Para un huérfano, además asigna el pedido, y queda registrado en el mismo evento.
- Las observaciones posteriores se siguen validando de forma automática. Las excepciones solo cubren esos valores exactos; cualquier otra diferencia vuelve a ser `inconsistente_con_validado`. Una validación manual nunca vuelve válidas las observaciones futuras en general.

La búsqueda de pagos (`searchPayments`) solo devuelve números de pago; ningún otro campo del resultado resumido se usa para cambiar estados.

## 8. Avisos, bandeja y reconciliación

**Principio:** la base es correcta cuando coincide con Mercado Pago, no cuando se respondió 200.

### Aviso (12.3)

1. Validar la firma `x-signature` (`id:[data.id];request-id:[x-request-id];ts:[ts];`, HMAC-SHA256 con `MP_WEBHOOK_SECRET`, comparación en tiempo constante). Firma inválida o faltante: 401, sin cambios. Si los avisos de `notification_url` llegan sin firma, se consulta antes de aceptarlos.
2. Guardar el aviso en `payment_notifications`. Si falla: 500.
3. Procesar con la función de confirmación.
4. Responder 200 **solo si el paso 3 terminó**. Si falla: 500; la fila queda pendiente.

Solo se procesa el tipo `payment`; los demás se registran como ignorados y se responde 200.

### Reconciliador (12.3b)

Worker aparte en `reconciler/`, con la misma base D1 y el token. No tiene rutas: responde 404 a cualquier consulta y solo corre por Cron Trigger, cada 15 minutos. En local se prueba con `wrangler dev --test-scheduled`.

Cada corrida:

1. Vuelve a procesar los avisos pendientes o con error de la bandeja.
2. Barre los pagos de la cuenta por fecha (sección 9).
3. Reintenta los cierres "cerrando".
4. Compara cada pedido sin resolver con Mercado Pago; si no coinciden, aplica la función y registra la discrepancia.

Hasta la etapa 6, un script de consola de solo lectura muestra avisos pendientes, antigüedad del último barrido completo, incidencias abiertas y anomalías.

**Por qué un Worker aparte:** no depende de cómo Astro arma el Worker de la tienda (agregarle un `scheduled` requiere personalizar esa entrada, no verificado en @astrojs/cloudflare 14), no expone rutas, se despliega y se vuelve atrás sin tocar la tienda y repite el patrón de `admin/`. Costo: el token vive en dos Workers y hay que rotarlo en los dos. Los límites de Cron Triggers del plan de Workers se confirman al decidir la publicación (etapa 8).

## 9. Barrido de pagos por fecha

`GET /v1/payments/search` con `range=date_last_updated`, fechas explícitas en ISO 8601 con zona horaria, `sort=date_last_updated`, `criteria=asc` y `limit=50`.

### Ventanas

- Ventanas en segundos enteros que **comparten el segundo del borde**: `[s0, s1]`, `[s1, s2]`, … El segundo del borde se lee dos veces (sin duplicados, por idempotencia) y no queda hueco aunque cambie la inclusividad de un extremo; solo habría hueco si los dos fueran exclusivos, descartado por la observación `[T, T]`.
- Solo se barren ventanas terminadas: `s1 ≤ ahora − 5 minutos`.
- **Ventana completa** solo si: respuesta 200, `paging.total` presente, cantidad recibida igual a `paging.total` y no mayor a 50, todas las fechas dentro de la ventana y sin ids repetidos. Si no se cumple, o hay error 1000, la ventana queda incompleta.
- **División adaptativa:** si `paging.total > 50` o la cantidad recibida no coincide con el total, la ventana se parte en mitades hasta que cada una entre en una sola respuesta. No se usa `offset` (el límite de 10.000 no se alcanza).
- **Más de 50 pagos en un mismo segundo:** doble lectura estable con `sort=id`, `criteria=asc` y `offset`: dos lecturas completas; la ventana está completa solo si los dos conjuntos de ids son iguales y su tamaño coincide con los dos totales. Hasta 3 intentos; si no se estabiliza, queda incompleta. Con 9.999 pagos o más en un segundo queda incompleta con aviso.
- **Marca de avance** (`reconciliation_runs`): avanza solo a lo largo de ventanas completas y contiguas. Una ventana incompleta detiene la marca en el segundo anterior; la corrida siguiente la repite.
- Ninguna consulta supera 365 días ni va más allá de 12 meses.

### Solapamiento y demoras

| Red | Cubre una demora de indexación de hasta | Fundamento |
|---|---|---|
| Margen de 5 minutos antes de leer una ventana | 5 minutos | Operativo |
| Cada corrida vuelve a leer la última hora | 1 hora | Operativo (unas 700 veces la demora observada de 5 s) |
| Barrido diario de los últimos 30 días | 30 días | Operativo, limitado por el costo de consultas |
| Avisos con reintentos durante días | Independiente de la búsqueda | Documentado |

Un pago que cambia durante el barrido sale de su ventana y entra en una posterior, todavía no leída. Una demora de indexación mayor a 30 días con el aviso perdido se omitiría: riesgo residual.

Para no consultar de más, se saltea `getPayment` cuando el `date_last_updated` del resultado es igual al guardado.

## 10. Estados

### Clase de cada pago

Cada pago conserva su estado real de Mercado Pago en `order_payments`, independiente de los demás.

| Clase | Estados |
|---|---|
| Vigente | `approved` (incluido `partially_refunded`) |
| En disputa | `in_mediation` (no cuenta como cobrado normal) |
| Contracargo | `charged_back` |
| Devuelto | `refunded` |
| Sin dinero | `pending`, `in_process`, `authorized`, `rejected`, `cancelled` |

Solo cuentan los pagos con estado validado en `order_payments`. Una observación rechazada o incoherente, guardada en `payment_events`, no cuenta como vigente ni de ninguna otra clase.

### Estado del pedido (`orders.status`)

Se recalcula en el mismo batch cada vez que cambia cualquiera de sus pagos. Resume el dinero, no las incidencias:

1. Algún pago vigente → `paid`.
2. Si no, alguno en disputa → `disputed`.
3. Si no, algún contracargo → `charged_back`.
4. Si no, alguno devuelto → `refunded`.
5. Si no → `pending`.

`orders.status` ya no tiene `cancelled`: se calcula solo a partir de los pagos (ver cancelación administrativa más abajo). El pedido puede volver a `paid` si aparece un pago tardío aprobado después de un reembolso. `orders.mp_payment_id` es el primer pago aprobado y nunca se reemplaza; `paid_at` es la primera vez que quedó pagado; `status_changed_at` registra el último cambio.

| Pagos | Pedido | Incidencias abiertas |
|---|---|---|
| 1 aprobado | `paid` | — |
| 2 aprobados | `paid` | `cobro_duplicado` |
| 2 aprobados, 1 devuelto | `paid` | `cobro_duplicado`, `devolucion` |
| 2 aprobados, 2 devueltos | `refunded` | — |
| 1 aprobado con devolución parcial | `paid` | `devolucion_parcial` |
| 1 aprobado y 1 en disputa | `paid` | `disputa`, `cobro_duplicado` |
| 1 aprobado y 1 con contracargo | `paid` | `contracargo`, `cobro_duplicado` |
| 1 solo pago en disputa | `disputed` | `disputa` |
| Disputa resuelta a favor | `paid` | `disputa` cerrada (`resuelta_por_mp`) |
| Disputa perdida | `charged_back` | `disputa` cerrada, `contracargo` abierta |
| 1 con contracargo | `charged_back` | `contracargo` |
| 1 devuelto y 1 con contracargo | `charged_back` | `contracargo` |
| Solo rechazados o cancelados | `pending` | — |
| 1 devuelto que nunca vimos aprobado (con `date_approved`) | `refunded` | — |
| `refunded` y luego un pago tardío aprobado | `paid` | `cobro_duplicado` o `posible_compra_repetida` |

### Cancelación administrativa

- Columnas aparte en `orders`: `cancelled_at`, `cancelled_by` y `cancel_reason` (obligatorio). No forma parte de `orders.status`.
- **Quién:** solo un administrador, desde el panel (etapa 6), con sesión.
- **Cuándo:** solo si el pedido **no tiene pagos validados vigentes ni en disputa**; si los tiene, la cancelación queda bloqueada. Además se propone exigir que no haya pagos en curso y que el checkout esté `cerrado` (pendiente de aprobación).
- **Diferencia con Mercado Pago:** `cancelled` como estado de **un pago** lo informa Mercado Pago y vive en `order_payments`; la cancelación administrativa es **del pedido** y la decide un administrador. No se relacionan.
- **Pago posterior:** se procesa normalmente con la función de confirmación (el estado del pedido se recalcula, por ejemplo a `paid`) y se abre la incidencia `pago_en_pedido_cancelado`. La cancelación queda registrada; el cobro no se descarta ni se oculta.
- Un pedido cancelado sin pagos sigue cubierto como "sin pagos observados" (verificación activa, avisos y barrido).

### Estado del checkout (`orders.checkout_state`)

```
abierto ──PUT──► cerrando ──GET confirma──► cerrado
                   └── PUT o GET fallan: sigue "cerrando" (503 al comprador; el reconciliador reintenta)
```

### Situación de los pagos de un pedido

Se calcula a partir de `order_payments`; no se guarda.

| Situación | Condición | ¿Bloquea los productos en común? |
|---|---|---|
| Sin pagos observados | No hay pagos | No, si la verificación sale limpia y el cierre está confirmado. Mientras se lo verifica activamente (abierto, cerrando o cerrado hace 7 días o menos), una verificación fallida o un cierre sin confirmar sí bloquean |
| Pago en curso | Algún pago `pending`, `in_process`, `authorized` o `in_mediation` | Sí, hasta que termine |
| Pagos definitivos | Todos `approved`, `rejected`, `cancelled`, `refunded` o `charged_back` | No |
| Anomalía | Un pago que no pasa la validación | Sí, hasta la revisión manual |

### Resolución (`orders.resolved_at`)

Solo con evidencia positiva: pedido pagado, todos sus pagos en estado definitivo, o revisión manual con motivo. **Nunca por tiempo ni por una búsqueda vacía.**

Un pedido "cerrado, sin pagos observados" nunca pasa a resuelto. Los 7 días son una **decisión operativa** que solo limita las consultas en el momento de "Ir a pagar"; después de ese plazo el pedido deja de verificarse antes de cada checkout, pero sigue cubierto sin límite por el barrido y los avisos. El riesgo no desaparece al cumplirse el plazo.

## 11. Incidencias, duplicados y devoluciones

### Incidencias (`order_incidents`)

- Tipos: `disputa`, `contracargo`, `devolucion`, `devolucion_parcial`, `cobro_duplicado`, `posible_compra_repetida`, `anomalia`, `pago_en_pedido_cancelado`.
- Asociadas al pago que las originó (`payment_id`) y, si corresponde, a otro pedido (`related_order_id`) y producto. Una `anomalia` de un pago huérfano tiene `order_id` vacío.
- Estado `abierta` o `cerrada`, con motivo (`resuelta_por_mp` o `revisada`), fecha, quién la cerró y nota.
- Solo se insertan, con `UNIQUE (kind, order_id, payment_id, related_order_id, product_id)`; nunca se borran.
- Historial en `incident_events` (solo se agrega): apertura, movimientos, notas, cierre.
- Cierre automático solo de `disputa`, cuando su pago deja `in_mediation`; si pasa a `charged_back` o `refunded`, se cierra y se abre la incidencia que corresponde. Las demás se cierran a mano.
- `paid` nunca oculta nada: el panel (etapa 6) y el script de consola muestran el estado del pedido junto con sus incidencias abiertas.

### Duplicados

- **`cobro_duplicado`:** un segundo pago aprobado en el mismo pedido.
- **`posible_compra_repetida`:** al pasar un pedido a `paid`, si existe otro pedido `paid` con el mismo producto y del mismo comprador (mismo email normalizado o mismo `payer.id` de Mercado Pago), sin plazo. No cuenta un pedido anterior reembolsado o con contracargo. Se registra en el mismo batch con `INSERT … SELECT`; con dos pagos simultáneos, el segundo batch ve al primero y siempre queda un caso por par.
- **Pago tardío** de un pedido anterior X cuando el pedido Y ya está pagado por el mismo producto: el pago se asocia siempre a X (su `external_reference`), X pasa a `paid` con su propio pago, Y no se toca, y se abre `posible_compra_repetida` (X ↔ Y). Los dos quedan pagados porque los dos cobros existieron; el reembolso es manual, y su aviso lleva el pago a `refunded`.
- Solo participan pagos con estado validado en `order_payments`.
- No se bloquea ningún pago, no se fusionan pedidos y no se reembolsa nada automáticamente.

### Devoluciones

- `payment_refunds`: una fila por devolución de Mercado Pago (`refund_id` como clave), con `payment_id`, `amount_cents`, `status`, `date_created` y `recorded_at`. Fuente: el arreglo `refunds` de `getPayment`, o `GET /v1/payments/{id}/refunds` si falta.
- El importe de cada devolución es inmutable: si Mercado Pago informa otro importe para el mismo `refund_id`, se conserva el original y se abre una `anomalia` con los dos valores.
- `order_payments.refunded_cents` guarda el `transaction_amount_refunded` de Mercado Pago y se compara con la suma de `payment_refunds`; si no coinciden, se guardan los dos y se abre una `anomalia`.
- Varias devoluciones parciales del mismo pago generan **una** incidencia `devolucion_parcial`; cada movimiento queda en `payment_refunds` y en el historial de la incidencia.

## 12. Vaciado del carrito

- Solo cuando el pedido figura `paid` en la base.
- En cada página, si existe `jf_sesion`, se buscan los pedidos pagados de la sesión con `cart_cleared_at` vacío. Por cada uno se quitan del carrito los productos de sus ítems y se marca `cart_cleared_at`.
- En `/compra/exito` y `/compra/pendiente`, el `payment_id` de la dirección solo se consulta si su `external_reference` es un pedido de la sesión; se aplica con la función de confirmación. Así el carrito se vacía en la misma visita aunque el aviso no haya llegado.
- Un pago pendiente, en curso o rechazado no vacía nada.
- **Limitación:** un producto que se vuelve a agregar durante el pago y que estaba en el pedido pagado también se quita: con el carrito sin cantidades no se distinguen las dos incorporaciones.
- Si la cookie se perdió, el carrito de esa sesión no se vacía; el pedido igual queda pagado.

## 13. Política de acceso y decisiones manuales

Se implementa en la etapa 5; queda definida ahora. **El acceso no se decide por `orders.status`**, sino con una función que lee todos los pagos, las incidencias abiertas y las decisiones manuales del pedido.

| Situación | Acceso a las descargas |
|---|---|
| Sin pagos vigentes ni en disputa | No |
| Algún pago vigente y validado | Sí |
| Vigente con devolución parcial | Sí, con `devolucion_parcial` abierta |
| Único pago en disputa | Suspendido hasta que se resuelva |
| Único pago con contracargo | Revocado |
| Todos los pagos devueltos | Revocado |
| 1 vigente y otro en disputa | Sí, con la incidencia abierta y visible |
| 1 vigente y otro con contracargo | Sí, con la incidencia abierta y visible |
| Devuelto + contracargo, sin vigentes | Revocado |
| Observación rechazada o incoherente (`anomalia`) | No cuenta: solo cuentan los estados validados de `order_payments` |
| Decisión manual vigente | Tiene prioridad sobre todo lo anterior |

### Decisiones manuales (`access_overrides`)

- Se crean solo desde el panel, con sesión. Columnas: `order_id`, `product_id` opcional, `action` (`suspender` o `habilitar`), `reason` obligatorio y no vacío, `decided_by`, `decided_at`, y para dejarla sin efecto `revoked_by`, `revoked_at`, `revoke_reason`. Se agregan filas, nunca se borran; la vigente es la última no revocada.
- **Suspender:** se puede ante cualquier incidencia abierta, o sin incidencias, aunque exista otro pago válido.
- **Habilitar:** es una **excepción administrativa**. Puede dar acceso incluso sin pagos válidos; el panel pide una confirmación adicional y la muestra como "Acceso habilitado por excepción administrativa", separada del estado financiero. Los informes financieros no la cuentan.
- Ninguna decisión manual modifica `orders.status`, `order_payments`, `payment_refunds` ni `order_incidents`, ni hace nada en Mercado Pago.
- Límite conocido (etapa 5): un PDF ya descargado no se puede retirar.

## 14. Modelo de datos

Migración `0005` (12.2), salvo lo indicado:

| Tabla o columna | Contenido |
|---|---|
| `orders` (reconstruida) | `CHECK` de estado con `pending`, `paid`, `disputed`, `refunded`, `charged_back` (sin `cancelled` ni `rejected`). Columnas nuevas: `session_hash` (sin clave foránea), `checkout_state`, `preference_closed_at`, `resolved_at`, `cart_cleared_at`, `status_changed_at`, `cancelled_at`, `cancelled_by`, `cancel_reason`. Se reconstruye con `PRAGMA defer_foreign_keys`, porque `order_items` y `payment_events` la referencian; la migración conserva todos los pedidos e ítems y **se detiene con error** si encuentra un estado distinto de los permitidos |
| `checkout_sessions` | `id_hash`, `generation`, `created_at`, `last_seen_at` |
| `order_payments` | **Último estado validado** de cada pago: `payment_id` (clave), `order_id` (obligatorio), `status`, `status_detail`, `amount_cents`, `refunded_cents`, `currency`, `collector_id`, `payer_id`, `payment_type`, `date_approved`, `mp_updated_at`, `validation` (`automatica` o `manual`), `validation_exceptions`, `validated_event_id`, `first_seen_at`, `updated_at` |
| `payment_events` (existente, ampliada) | **Historial de observaciones** (ver abajo) |
| `payment_notifications` | Bandeja de avisos: id del aviso (único), `data.id`, tipo, firma válida, recibido, intentos, procesado, último error |
| `payment_refunds` | Ver sección 11 |
| `order_incidents` | Ver sección 11 |
| `incident_events` | Historial de cada incidencia |
| `reconciliation_runs` | Marca de avance contigua, ventanas incompletas y resultado de cada corrida |
| `access_overrides` | Se crea en la etapa que implemente el acceso (5 o 6) |

`payment_anomalies` no se crea: los huérfanos y las observaciones rechazadas quedan en `payment_events` con su incidencia.

### `payment_events`: qué se conserva y qué cambia

**Estado actual (revisado el 14 de noviembre de 2026):**
- Definida en `migrations/0001_initial.sql`: `id TEXT PRIMARY KEY`, `order_id TEXT REFERENCES orders (id)` (puede ser vacío), `mp_payment_id TEXT`, `status TEXT`, `received_at TEXT NOT NULL DEFAULT (datetime('now'))`.
- Sin índices propios (solo el de la clave primaria), sin restricciones adicionales y sin disparadores.
- Ningún código de la tienda, del panel, de los scripts ni de las pruebas la usa, ni aparece en los datos iniciales.
- La base local de trabajo tenía 0 filas el 14 de noviembre de 2026.
- Su `order_id` referencia a `orders`: la reconstrucción de `orders` en `0005` debe conservar esa referencia.

**Se conserva:** la tabla, su nombre y sus cinco columnas, con el mismo sentido: `id` (identificador del evento), `order_id` (pedido asociado; vacío para huérfanos), `mp_payment_id`, `status` (estado informado en esa observación) y `received_at` (cuándo se observó).

**Cambia, solo agregando columnas** (`ALTER TABLE … ADD COLUMN`, sin reconstruir):
- `kind`: `aplicada`, `desactualizada`, `rechazada_validacion`, `inconsistente_con_validado`, `validacion_manual`, `asignacion_manual`, `error_aplicacion`.
- `source`: `aviso`, `bandeja`, `barrido`, `verificacion`, `retorno`, `panel`.
- `notification_id` (el aviso de la bandeja que la originó, si hubo).
- Datos observados: `status_detail`, `amount_cents`, `refunded_cents`, `currency`, `collector_id`, `external_reference`, `payer_id`, `payment_type`, `mp_updated_at`.
- `validation_errors` (lista de errores de validación).
- Para acciones manuales: `actor`, `reason`, `controls` (controles realizados).

**Índices nuevos:** por `(mp_payment_id, received_at)`, por `(order_id, received_at)` y uno parcial por `received_at` con `WHERE order_id IS NULL` para listar huérfanos.

**Cuándo se escribe:** en cada observación que no es idéntica al estado validado (aplicada, desactualizada, rechazada o incoherente), en cada acción manual y en cada error de aplicación. Una observación idéntica no se repite en el historial; si llegó por aviso, queda en la bandeja. Así se puede reconstruir qué se recibió, de dónde, cuándo, qué se aplicó y qué no, y por qué.

**Datos que no se guardan:** datos de tarjeta, identificación y email del pagador que informa Mercado Pago, ni el cuerpo completo de avisos o pagos.

Nunca se guardan el token, la clave secreta de avisos, el cuerpo completo de un aviso ni datos de tarjetas. Los pedidos anteriores a la migración quedan sin sesión (son datos de prueba).

## 15. Seguridad, privacidad y concurrencia

- El token solo viaja a la API de Mercado Pago; la API solo puede cambiarse hacia `127.0.0.1` para las pruebas. Los registros solo guardan motivos breves.
- La sesión de pago solo se usa con su identificador, que está en una cookie HttpOnly; un número de pedido no da acceso a nada.
- Respuestas sin señales: con un email que tiene pedidos en curso y con uno que no, la respuesta es la misma (código, redirección y encabezados).
- Concurrencia:

| Situación | Protección |
|---|---|
| Doble clic, reenvío o dos pestañas | Mismo número de pedido + `ON CONFLICT DO NOTHING`; ítems guardados solo si el pedido es el de este envío |
| Dos preferencias creadas a la vez | `UPDATE … WHERE mp_preference_id IS NULL`: queda la primera |
| Dos avances de generación a la vez | `UPDATE … WHERE generation = ?` |
| Dos pagos distintos aprobados a la vez | Batches de D1 aplicados de a uno; recálculo del estado; caso registrado por el segundo |
| Avisos repetidos o fuera de orden | `UNIQUE` del aviso, guardia de `mp_updated_at`, función idempotente |
| Un pago se aplica entre la verificación y la redirección | El comprador puede llegar a un checkout ya pagado y cerrado; si se creó un segundo pago antes del cierre, queda como `cobro_duplicado` |

## 16. Subpasos y alcance

| Subpaso | Qué abarca | Estado |
|---|---|---|
| 12.1 | Retornos con dirección pública temporal | Hecho el 14 de noviembre de 2026, sin cambios de código |
| 12.2 | Migración `0005`; `getPayment`, `searchPayments` (por referencia y por fecha), `closePreference`; función de confirmación con validación, `collector_id`, estado del pedido, incidencias, devoluciones y anomalías; pruebas a nivel de función | Pendiente. Requiere aprobación |
| 12.3 | Aviso de Mercado Pago con firma, bandeja y 200 solo después de procesar; `notification_url` en la preferencia | Pendiente. Requiere aprobación |
| 12.3b | Reconciliador en `reconciler/`: bandeja, barrido, cierres pendientes, comparación; script de consola | Pendiente. Requiere aprobación |
| 12.4a | Sesión de pago, huella, reutilización, email, verificación previa, cierre de preferencias, exclusión del efectivo, 409/503 | Pendiente. Requiere aprobación |
| 12.4b | Retorno verificado, vaciado del carrito y mensajes según el estado real | Pendiente. Requiere aprobación |
| 12.5 | Roturas nuevas, prueba manual completa en sandbox, README y ROADMAP | Pendiente. Requiere aprobación |

La política de acceso y las decisiones manuales se implementan en las etapas 5 y 6.

**Cambios a decisiones anteriores:** el paso 11 creaba un pedido nuevo en cada carga del carrito; ahora se reutiliza el de la generación actual si coincide en todo. Con un pago rechazado o cancelado se sigue creando un pedido nuevo.

## 17. Pruebas previstas

**Ninguna prueba de esta sección se ejecutó todavía**, salvo las marcadas como ejecutadas en la última tabla. Son pruebas diseñadas: se implementan con cada subpaso.

**Tipos:**
- **Automática:** corre con `npm run test:*` contra el simulador local de Mercado Pago (ampliado con pagos, búsqueda con sus límites reales, cierres y avisos firmados). Sin sandbox ni intervención.
- **Rotura:** automática, con `test:mutations --suite=products`; rompe una protección en una copia temporal y exige que las pruebas lo detecten. Una rotura que falla por `0xC0000409` queda inválida y no se repite sin autorización.
- **Sandbox, sin intervención:** consulta o acción de solo lectura (o autorizada) contra la API de Mercado Pago, que hace Claude.
- **Sandbox, con intervención de Joaquín:** requiere iniciar sesión con la cuenta compradora de prueba o pagar en Checkout Pro.

### Automáticas (todas pendientes)

**Huella y cantidades (12.4a)**
- H1 La pestaña 1 muestra {A}, la 2 agrega B; la 1 envía: 409 con {A, B}, sin pedido ni preferencia.
- H2 Cambio de precio entre mostrar y enviar: 409 con el precio nuevo; el reenvío usa el precio nuevo.
- H3 Producto despublicado entre mostrar y enviar: 409 sin ese producto.
- H4 Mismo carrito en dos pestañas: el pedido y la preferencia coinciden con lo mostrado.
- H5 Huella alterada, vacía o ausente: 409 o 400, sin pedido.
- H6 Doble clic con huella correcta: 1 pedido y 1 preferencia.
- H7 Huella correcta pero el pedido de la generación tiene otros ítems: 409, sin redirigir.
- H8 Después de un 409, el reenvío sigue normalmente.
- H9 En todos los casos, los ítems que recibe el simulador son los de la página enviada.
- Q1 Cookie con un id repetido: una sola unidad en carrito, pedido y preferencia.
- Q2 Un campo `cantidad` agregado a mano se ignora.

**Sesión y reutilización (12.4a)**
- R1 Volver atrás desde Mercado Pago e "Ir a pagar": mismo pedido y misma dirección de pago.
- R2 Recargar el carrito 3 veces: 1 pedido.
- R3 Dos pestañas a la vez con la misma sesión: 1 pedido y 1 preferencia.
- R4 Agregar o quitar un producto: generación nueva; el pedido anterior intacto.
- R5 Pedido vencido o a menos de 30 minutos de vencer: no se reutiliza.
- R6 Pedido `paid`, `refunded`, `charged_back` o `disputed`, o cancelado por un administrador: no se reutiliza.
- R7 Pedido con un pago `rejected` registrado: pedido nuevo.
- R8 Dos cargas simultáneas sin cookie: queda una sesión y los dos envíos dan 1 pedido.
- R9 `jf_sesion` inventada o con otro formato: sesión nueva, sin acceso a pedidos ajenos.
- R10 Dos avances de generación simultáneos: avanza una vez.
- R11 Diez cambios de email seguidos: todos los pedidos siguen vinculados a la sesión.
- SS1 Cada visita al carrito renueva la cookie a 30 días y actualiza `last_seen_at`.
- SS2 Sesión con `last_seen_at` de más de 30 días: el servidor crea una sesión nueva.
- SS3 Cookie borrada con pedidos sin resolver en la sesión anterior: sesión nueva; los pedidos anteriores conservan su `session_hash`; un pago tardío de uno de ellos se aplica.
- SS4 Limpieza de sesiones: borra solo sesiones inactivas sin pedidos sin resolver; pedidos, pagos, devoluciones, incidencias e historial quedan idénticos.

**Email (12.4a)**
- E1 `"  Comprador@Example.COM "` frente a `comprador@example.com`: mismo email, mismo pedido.
- E2 Espacios en el medio, sin arroba, sin dominio o 255 caracteres: 422.
- E3 "José" en NFC y en NFD: mismo email.
- E4 `juan+1@gmail.com` frente a `juan@gmail.com`: pedidos distintos.
- E5 Cambio de email sin pagos previos: 409, luego pedido nuevo; el anterior intacto; la respuesta no contiene datos del anterior.
- E6 Secuencia email 1 → email 2 → email 1: el primer pedido nunca se reutiliza.
- E7 Coincidencia solo por email con un pago en curso en otra sesión: checkout normal, sin datos del otro pedido.
- E8 Mismo envío con un email con pedidos en curso y con uno sin pedidos: misma respuesta salvo el número de preferencia.
- E9 Los dos pedidos de E7 se pagan: `posible_compra_repetida` con coincidencia por email.
- E10 En respuestas 409, 422, 503 y de bloqueo: ningún dato de otro pedido en el HTML.

**Verificación previa y concurrencia (12.4a)**
- P1 Pago `in_process` en un pedido con A y carrito {A, B}: bloqueo de todo el checkout, sin pedido con B, sin preferencia nueva.
- P2 Igual, pero el comprador quita A y paga {B}: se permite.
- P3 El pago de A pasa a `approved`: se aplica, A sale del carrito, 409 por huella y luego pedido solo con B.
- P4 La búsqueda informa un pago: se llama a `getPayment` y se valida todo.
- P5 La búsqueda dice `approved` y `getPayment` dice `rejected`: vale `rejected`.
- P6 `getPayment` con monto distinto: observación rechazada, anomalía, bloqueo de esos productos, sin pedido nuevo.
- P7 Búsqueda sin respuesta en el tiempo: 503, 0 pedidos y 0 preferencias.
- P8 Respuestas ambiguas (JSON inválido, sin lista, total mayor que resultados, otro `external_reference`, `getPayment` falla): 503.
- P9 "Reintentar" después de que Mercado Pago se recupera: sigue con la misma generación.
- P10 Muchos pedidos relevantes con Mercado Pago lento y una consulta sin respuesta: 503 sin pedido ni preferencia; los estados definitivos encontrados quedan guardados y el reintento consulta menos.
- P11 Pedidos sin productos en común: no se consultan.
- CF1 Nunca hay más consultas simultáneas que las configuradas (el simulador cuenta las conexiones abiertas).
- CF2 Configuración fuera de rango (por ejemplo, 10 consultas simultáneas o 60 s): se usan los valores iniciales y se registra.
- CF3 30 pedidos relevantes con el simulador a 200 ms: se verifican todos dentro del tiempo; sin límite de cantidad.
- CF4 21 pedidos relevantes: se registra la alerta y la compra sigue.

**Cierre y medios de pago (12.2 y 12.4a)**
- C1 PUT 200 y GET con fecha pasada: cerrada.
- C2 PUT 200 y GET con fecha futura: no cerrada, 503.
- C3 PUT con error o sin respuesta: 503, `cerrando`; el reconciliador la cierra y confirma después.
- C4 Cada pedido nuevo cierra antes las preferencias abiertas de los pedidos relevantes.
- X1 La preferencia excluye `ticket` y `atm`.

**Confirmación, validación y estados (12.2)**
- L1 Pago de otra cuenta (`collector_id` distinto): observación rechazada, anomalía, sin cambios.
- N1 Monto distinto en un pago sin estado validado: no se crea en `order_payments`; evento `rechazada_validacion` con datos, fecha, origen y errores; anomalía; pedido sin cambios.
- N2 `external_reference` desconocido: evento con `order_id` vacío y anomalía sin pedido; aparece en la consulta de huérfanos.
- N3 Pago validado y después una observación incoherente: el estado validado se conserva; evento `inconsistente_con_validado`; anomalía.
- N4 Un aprobado válido y otro aprobado no válido en el mismo pedido: `paid` por el válido; sin `cobro_duplicado`; anomalía por el otro.
- N5 Observación desactualizada (más vieja que la validada): sin cambios; evento `desactualizada`.
- N6 Observación idéntica repetida por aviso y barrido: sin eventos nuevos en el historial.
- N7 Validación manual con responsable, motivo y controles: estado validado `manual` con las excepciones revisadas; evento `validacion_manual`.
- N8 Después de N7, una observación con otra diferencia no revisada: `inconsistente_con_validado`, no se aplica.
- N9 Después de N7, una observación con el mismo importe aceptado y estado nuevo (por ejemplo, `refunded`): se aplica.
- N10 Asignación manual de un huérfano a un pedido: evento `asignacion_manual`; recién ahí cuenta para ese pedido.
- N11 Falla de la base al aplicar: nada a medias; evento `error_aplicacion` cuando es posible; la bandeja reintenta.
- N12 Las columnas guardadas no contienen datos de tarjeta ni identificación ni email del pagador.
- G1–G15 Una prueba por cada fila de la tabla de estados de la sección 10, también con avisos en orden invertido y repetidos: cada pago conserva su estado, `mp_payment_id` no cambia y las incidencias no se duplican ni se borran.
- G16 Un pedido sin pagos observados nunca queda resuelto: se simulan 72 horas, 7 días y 30 días; a los 7 días deja de consultarse antes de cada checkout.
- G17 Un pago tardío aplicado a un pedido "cerrado, sin pagos observados" o ya resuelto.
- CA1 Cancelación administrativa sin pagos: se registran fecha, responsable y motivo; `orders.status` no cambia.
- CA2 Cancelación con un pago vigente o en disputa: rechazada.
- CA3 Cancelación sin motivo: rechazada.
- CA4 Pago aprobado posterior a la cancelación: se aplica, el pedido pasa a `paid`, se abre `pago_en_pedido_cancelado` y la cancelación queda registrada.
- CA5 La migración se detiene con error si un pedido existente tiene un estado no permitido.

**Duplicados y devoluciones (12.2)**
- D1 Dos pedidos distintos, mismo email y producto, los dos pagados: los dos `paid` y 1 `posible_compra_repetida`.
- D2 Otro email, mismo `payer.id`: 1 caso por pagador.
- D3 Mismo comprador, productos distintos: ningún caso.
- D4 Los dos pedidos aprobados a la vez: exactamente 1 caso.
- D5 El mismo aviso repetido: 1 caso.
- D6 Pedido anterior reembolsado y compra nueva: ningún caso.
- D7 Segundo pago aprobado en el mismo pedido: `cobro_duplicado`.
- D8 Pago tardío de X con Y ya pagado por el mismo producto: X y Y pagados, Y sin cambios, 1 caso.
- D9 El mismo pago tardío por aviso, bandeja y barrido: 1 aplicación y 1 caso.
- DV1 Dos devoluciones parciales (30 + 20): 2 filas, total 50, una incidencia con 2 eventos.
- DV2 La misma devolución avisada dos veces: 1 fila y 1 evento.
- DV3 `transaction_amount_refunded` distinto de la suma: los dos valores guardados y anomalía.
- DV4 Mismo `refund_id` con otro importe: se conserva el original y anomalía.
- DV5 Devoluciones parciales que llegan al total: pago `refunded`; estado y acceso según las reglas.

**Avisos y reconciliación (12.3 y 12.3b)**
- W1 Firma inválida, faltante o de otro número: 401 sin cambios.
- W2 Falla de la base después de guardar el aviso: 500; el reconciliador la procesa; pagado una vez.
- W3 El aviso nunca llega: el barrido aplica el pago.
- W4 La base dice `pending` y Mercado Pago `approved`: corrección y evento registrado.
- W5 El reconciliador responde 404 a cualquier consulta.

**Barrido (12.3b)**
- B1 120 pagos en una ventana: división hasta 50 o menos, sin `offset`.
- B2 70 pagos en un segundo: doble lectura estable y 70 aplicados.
- B3 Uno sale de ese segundo durante la primera lectura: se repite y se completa; el que salió se aplica en su segundo nuevo.
- B4 Inestable en 3 intentos: incompleta, la marca no avanza.
- B5 10.000 pagos en un segundo (simulado): incompleta con aviso.
- B6 Simulador que limita `limit` en silencio (50 de 70): se detecta y se divide.
- B7 Respuesta sin `paging.total`, con más resultados que el límite, fechas fuera de rango o error 1000: incompleta.
- B8 Un pago se actualiza durante el barrido: aparece en una ventana posterior.
- B9 Demora de indexación de 30 minutos: la recupera el solapamiento; de 2 horas: el barrido diario; de 40 días con aviso perdido: **no** se recupera (documenta el riesgo).
- B10 Ventanas 1, 2 y 4 completas, 3 incompleta: la marca queda al final de la 2.
- B11 Pagos en cada segundo de borde con las cuatro variantes de inclusividad: sin omisiones en las tres posibles; la de dos extremos exclusivos falla a propósito.
- B12 Rango mayor a 365 días: nunca se pide.

**Vaciado del carrito (12.4b)**
- V1 Carrito {A, B} pagado mientras se agrega C: queda {C}.
- V2 Pago pendiente, en curso o rechazado: el carrito no cambia.
- V3 Producto re-agregado durante el pago: se quita (limitación documentada).
- V4 `payment_id` de otro pedido en `/compra/exito`: no se consulta.
- V5 Pago completado después de perder la cookie: el pedido queda pagado; el carrito de la sesión nueva no cambia.

**Acceso y decisiones manuales (etapas 5 y 6)**
- A1–A11 Una prueba por cada fila de la política de acceso, con `orders.status` forzado a un valor contradictorio.
- A12 1 vigente y otro en disputa o con contracargo: acceso sí, incidencia visible.
- O1 Habilitación manual sin pagos válidos: acceso sí; `orders.status` sigue `pending`; figura como excepción.
- O2 Suspensión manual con un pago vigente: acceso no; ningún estado cambia.
- O3 Decisión manual sin motivo: rechazada.
- O4 Revocar una decisión: acceso calculado; historial completo.
- O5 Antes y después de cualquier decisión manual: `orders`, `order_payments`, `payment_refunds` y `order_incidents` idénticas.

### Roturas (12.5, automáticas, todas pendientes)

Una por protección: huella ignorada o sin precios; normalización del email incompleta; bloqueo por email; datos de otro pedido en un aviso; pago aplicado desde el resumen de la búsqueda; falla de consulta que crea el pedido igual; tiempo agotado que crea el pedido igual; más consultas simultáneas que las configuradas; cierre dado por hecho sin GET; marca que avanza sobre una ventana incompleta; estado del pedido sin recalcular; incidencia que se borra o se duplica; acceso decidido por `orders.status`; observación rechazada o incoherente contada como vigente; estado validado pisado por una observación incoherente; historial escrito sin cambios u omitido en un rechazo; validación manual que acepta cualquier observación posterior; cancelación administrativa que cambia `orders.status` o permitida con pagos vigentes; limpieza de sesiones que borra pedidos o historial.

### Sandbox

| N.º | Prueba | Tipo | Estado |
|---|---|---|---|
| M1 | Pestaña vieja con tarjeta después del cierre; preferencia cerrada abierta de nuevo | Con intervención | **Pendiente** contra la implementación. Se exploró el comportamiento de Mercado Pago el 14/11 con preferencias fuera de la tienda (ver abajo) |
| M2 | Cierre al tocar "Pagar" y después de creado el pago (`CONT`) | Con intervención | **Pendiente** contra la implementación. Explorado el 14/11 |
| M3 | Con el efectivo excluido, Checkout Pro no ofrece Pago Fácil ni Rapipago | Con intervención | **Pendiente** contra la implementación. Explorado el 14/11 |
| M4 | Volver atrás desde Checkout Pro y tocar "Ir a pagar": mismo `pref_id` | Con intervención | Pendiente |
| M5 | Dos pestañas abiertas en un perfil nuevo: un solo pedido | Con intervención | Pendiente |
| M6 | Dos pedidos distintos pagados con `APRO`: los dos pagados y 1 caso | Con intervención | Pendiente |
| M7 | Un aviso real llega, deja el pedido pagado y se anota si viene firmado | Con intervención | Pendiente (necesita la clave secreta de avisos) |
| M8 | Un reembolso | Sin intervención (Claude, por la API, con autorización) o con intervención (desde la cuenta vendedora) | Pendiente |
| M9 | Consultar si el ticket de prueba `188572146223` pasa solo a `cancelled` | Sin intervención (solo lectura) | Pendiente, desde el 17/11, cuando Joaquín lo pida |
| M10 | `wrangler dev --test-scheduled` en el Worker del reconciliador | Local, sin intervención | Pendiente (antes de 12.3b) |

Método para todas las pruebas con navegador: se registra cada navegación de cada pestaña, y el perfil del navegador se borra recién después del análisis.

### Ejecutadas

| Qué | Cuándo | Contra qué | Resultado |
|---|---|---|---|
| Retornos de Mercado Pago (12.1) | 14/11/2026 | La tienda actual (paso 11), con túnel | `APRO` volvió solo a `/compra/exito`; `CONT` y `OTHE` con "Volver al sitio"; base y carrito sin cambios |
| Exploraciones del sandbox de la sección 3: cierre de preferencias (tarjeta y efectivo, pestañas viejas, reapertura), carreras de cierre, medios de pago con y sin exclusión, límites, orden e inclusividad de la búsqueda, `GET /users/me`, merchant orders, barrido por fecha | 14/11/2026 | Preferencias de prueba creadas fuera de la tienda | Ver sección 3. **Son exploraciones del comportamiento de Mercado Pago, no pruebas de la implementación** |

## 18. Riesgos residuales y limitaciones

1. **Pago con tarjeta creado segundos antes del cierre y todavía no visible:** puede haber un cobro doble. Lo detectan el aviso o el barrido, queda la incidencia y se reembolsa a mano.
2. **Cookie borrada, navegación privada cerrada u otro dispositivo:** la sesión nueva no conoce los pedidos anteriores y puede haber un cobro doble. Mismo mecanismo de detección. Cerrarlo requiere identificar al comprador (por ejemplo, por email en la etapa 5).
3. **Ausencia de garantías de la búsqueda:** no hay un tiempo máximo publicado para que un pago aparezca. Los márgenes de 5 minutos, 1 hora y 30 días son operativos. Una demora mayor a 30 días con el aviso perdido se omitiría.
4. **Los 7 días de verificación activa** son una decisión operativa; después de ese plazo el riesgo sigue cubierto solo por el barrido y los avisos.
5. **Mercado Pago caído:** los checkouts se bloquean por regla y la reconciliación se demora hasta que vuelva.
6. **Aviso y reconciliador caídos a la vez:** la detección se demora; al volver, el barrido se pone al día desde la marca, dentro de los 12 meses de la búsqueda.
7. **Sin alertas hasta la etapa 6:** las incidencias pueden quedar sin ver si no se consulta el script.
8. **Pagos `in_process`:** bloquean esos productos en la sesión mientras sigan así. En el sandbox, los `CONT` siguen así más de un día; en producción Mercado Pago dice "en unas horas", sin garantía.
9. **Límite de `limit` no verificado:** el diseño no depende de él (cantidad igual al total); por decisión de Joaquín queda como no verificado, sin generar más de 50 pagos de prueba.
10. **Orden por id:** comprobado con ids del mismo largo; la doble lectura compara conjuntos y no depende del tipo de orden.
11. **Evidencia del sandbox limitada:** pocas ejecuciones; producción puede comportarse distinto.
12. **Carrito sin cantidades:** un producto re-agregado durante el pago se quita igual al confirmarse.
13. **Pagos en efectivo excluidos:** quienes solo pagan en efectivo no pueden comprar. No hay datos de ventas para estimar cuántos son.
14. **PDF descargado:** no se puede retirar (etapa 5).
15. **Token en dos Workers:** hay que rotarlo en los dos.
16. **Concurrencia y tiempo de verificación:** 6 consultas y 10 s son valores operativos; con Mercado Pago lento de forma sostenida, una sesión con muchos pedidos relevantes recibe 503 hasta que la API se normalice.
17. **Cookie de sesión por inactividad:** una sesión que se usa siempre antes de los 30 días no vence nunca; se acepta, porque solo vincula el navegador con sus propios pedidos.
18. **Falla de arranque `0xC0000409`:** sigue sin resolverse (ver `docs/REVISION-PASO-8.md`); puede invalidar roturas de los subpasos nuevos.

## 19. Comprobaciones pendientes antes de implementar

- Antes de 12.2: ninguna. La búsqueda por `external_reference` y `GET /users/me` ya se observaron el 14 de noviembre de 2026 (sección 3).
- Antes de 12.3: si los avisos de `notification_url` llegan firmados; crear la clave secreta en el panel (`MP_WEBHOOK_SECRET`, la carga Joaquín en `.dev.vars`).
- Antes de 12.3b: el funcionamiento de `wrangler dev --test-scheduled` en el Worker aparte. El máximo real de `limit` queda como no verificado por decisión (riesgo 9).
- Desde el 17 de noviembre de 2026: consultar si el ticket de prueba `188572146223` pasa solo a `cancelled` después de vencer. Lo hace Claude, en solo lectura, cuando Joaquín lo pida en una sesión.
- Si alguna comprobación difiere de lo esperado, se consulta antes de seguir.

## 20. Fuentes

- [Notificaciones de pago, Checkout Pro](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro/payment-notifications)
- [Webhooks, firma y manifiesto](https://www.mercadopago.com.ar/developers/en/docs/checkout-api-v2/notifications)
- [Búsqueda de pagos](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/search-payments/get)
- [Cancelación de pagos](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-api-payments/create-cancellation/put)
- [Vencimiento de pagos en efectivo, Checkout Pro](https://www.mercadopago.com.ar/developers/es/docs/checkout-pro/additional-settings/expiration-date)
- [Búsqueda de merchant orders](https://www.mercadopago.com.ar/developers/en/reference/online-payments/checkout-pro/merchant_orders/search-merchant-order/get)
- [Límites de Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits) y [cambio del 9 de abril de 2026 sobre conexiones simultáneas](https://developers.cloudflare.com/changelog/2026-04-09-relaxed-connection-limiting)
